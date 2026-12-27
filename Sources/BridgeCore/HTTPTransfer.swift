import Foundation
import Darwin

public enum ResumePolicy {
    public static func validate(_ response:HTTPURLResponse,file:Asset,offset:Int64)throws{
        _=try WebPolicy.check(response)
        guard offset>=0,offset<file.bytes, response.expectedContentLength<0 || response.expectedContentLength==file.bytes-offset else{throw Failure("Unexpected response length. No data appended.")}
        if let tag=file.etag,tag != response.value(forHTTPHeaderField:"ETag") {throw Failure("The server changed the file identity. Start a new download.")}
        if offset>0 || response.statusCode==206 {
            guard file.resumable,response.statusCode==206,
                response.value(forHTTPHeaderField:"Content-Range")=="bytes \(offset)-\(file.bytes-1)/\(file.bytes)" else {throw Failure("The server did not confirm the requested range. Partial retained without appending.")}
        }
    }
}

/// Serial delegate writes network buffers directly to the selected volume.
final class HTTPTransfer:WebPolicy,URLSessionDataDelegate,@unchecked Sendable {
    let file:Asset,place:Place,part:URL,offset:Int64
    let onProgress:@Sendable (Int64)->Void
    var remoteSink:FileHandle?
    private var output:FileHandle?,written:Int64=0
    private var failure:Error?,last=Date.distantPast,checked=Date.distantPast
    private var completion:CheckedContinuation<Void,Error>?
    private var session:URLSession?
    init(file:Asset,place:Place,part:URL,offset:Int64,onProgress:@escaping @Sendable (Int64)->Void){
        self.file=file;self.place=place;self.part=part;self.offset=offset;self.onProgress=onProgress
    }
    func start(authenticated:Bool) async throws{
        guard offset==0 || file.resumable else {throw Failure("No strong validator is available for this partial. Start a fresh download.")}
        var req=try Self.request(file.url,authenticated:authenticated)
        if offset>0{
            req.setValue("bytes=\(offset)-",forHTTPHeaderField:"Range")
            if let tag=file.etag{req.setValue(tag,forHTTPHeaderField:"If-Range")}
        }
        let s=URLSession(configuration:Self.config,delegate:self,delegateQueue:nil)
        session=s
        defer{s.finishTasksAndInvalidate();session=nil}
        let task=s.dataTask(with:req)
        try await withTaskCancellationHandler{
            try await withCheckedThrowingContinuation{(c:CheckedContinuation<Void,Error>) in
                completion=c
                task.resume()
                if Task.isCancelled{task.cancel()}
            }
        }onCancel:{task.cancel()}
    }
    func urlSession(_ session:URLSession,dataTask:URLSessionDataTask,didReceive response:URLResponse,completionHandler:@escaping (URLSession.ResponseDisposition)->Void){
        do{
            let h=try WebPolicy.check(response)
            try ResumePolicy.validate(h,file:file,offset:offset)
            if let remoteSink {
                output=remoteSink;onProgress(offset);completionHandler(.allow);return
            }
            try place.validate()
            let flags=O_WRONLY|O_NOFOLLOW|O_APPEND|(offset==0 ? O_CREAT|O_EXCL:0)
            let fd=open(part.path,flags,0o600)
            guard fd>=0 else {throw Failure("Cannot safely open the partial file on this volume.")}
            output=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
            var st=stat()
            guard fstat(fd,&st)==0,st.st_mode & S_IFMT==S_IFREG,st.st_nlink==1,st.st_size==offset,st.st_uid==getuid() else{throw Failure("Partial file changed. No bytes appended.")}
            if !place.tele && flock(fd,LOCK_EX|LOCK_NB) != 0 {throw Failure("Another writer holds the file or file locking is unsupported.")}
            onProgress(offset)
            completionHandler(.allow)
        }catch{failure=error;completionHandler(.cancel)}
    }
    func urlSession(_ session:URLSession,dataTask:URLSessionDataTask,didReceive data:Data){
        guard failure==nil else{return}
        do{
            guard let output,offset+written+Int64(data.count)<=file.bytes else{throw Failure("Transfer exceeded the expected file size.")}
            let now=Date()
            if remoteSink==nil && now.timeIntervalSince(checked)>2 {
                try place.validate()
                if place.tele && (Sample().diskFree ?? 0)<256*MiB {throw Failure("Local staging reserve reached. Partial retained.")}
                checked=now
            }
            try output.write(contentsOf:data)
            written+=Int64(data.count)
            if now.timeIntervalSince(last)>0.15 || offset+written==file.bytes{onProgress(offset+written);last=now}
        }catch{failure=error;dataTask.cancel()}
    }
    func urlSession(_ session:URLSession,task:URLSessionTask,didCompleteWithError error:Error?){
        do{
            defer{try? output?.close();output=nil}
            if let e=failure ?? error {throw e}
            guard offset+written==file.bytes,let output else{throw Failure("Transfer interrupted. The partial file is intact.")}
            if !place.tele && remoteSink==nil{try output.synchronize()}
            try output.close()
            completion?.resume()
        }catch{completion?.resume(throwing:error)}
        completion=nil
    }
}
