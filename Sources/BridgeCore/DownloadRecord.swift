import Darwin
import Foundation
import CryptoKit

public enum DownloadState:String,Codable,Sendable {
    case queued="Queued",fetching="Fetching metadata",checking="Checking compatibility",downloading="Downloading",paused="Paused",transferring="Transferring",verifying="Verifying",completed="Completed",failed="Failed",disconnected="Destination disconnected",cancelled="Cancelled"
    public var working:Bool{[.checking,.fetching,.downloading,.verifying,.transferring].contains(self)}
}
public struct MissingDestination:LocalizedError {
    public init(){}
    public var errorDescription:String?{"The selected volume or worker is unavailable or its identity changed. Reconnect it or explicitly choose a replacement."}
}
public struct Place:Codable,Hashable,Identifiable,Sendable {
    public var name:String,path:String,volume:String?,ssh:UUID?,hostID:String?,tele:Bool
    public var id:String {ssh?.uuidString ?? path}
    public var url:URL{URL(fileURLWithPath:path,isDirectory:true)}
    public init(_ name:String,folder:URL,tele:Bool=false){
        self.name=name;self.tele=tele
        let canonical=folder.resolvingSymlinksInPath().standardizedFileURL
        path=canonical.path;volume=Self.identity(canonical)
    }
    public init(_ worker:Worker,info:HostInfo){
        name=worker.name+" • SSH";path="~/models";ssh=worker.id;hostID=info.id;tele=false
    }
    static func identity(_ url:URL)->String?{
        var fs=statfs()
        guard statfs(url.path,&fs)==0 else{return nil}
        let mount=withUnsafeBytes(of:fs.f_mntonname){String(decoding:$0.prefix{$0 != 0},as:UTF8.self)}
        let uuid=(try? url.resourceValues(forKeys:[.volumeUUIDStringKey]))?.volumeUUIDString
        return mount+"#"+(uuid ?? String(fs.f_fsid.val.0))
    }
    public func validate()throws{
        guard ssh==nil,let volume,Self.identity(url)==volume,url.resolvingSymlinksInPath().path==path else{throw MissingDestination()}
        if tele {
            guard TeleDrive().inspect().mounts.contains(where:{$0.path==path}) else{throw MissingDestination()}
        }
        guard FileManager.default.isWritableFile(atPath:path) else {throw Failure("The selected directory is read only.")}
    }
    public func check(bytes:Int64)throws {
        try validate()
        let v=Volume(url:url,tele:tele)
        try Self.requireSpace(bytes:bytes,free:v.free,local:Sample().diskFree,remote:v.remote)
    }
    public static func requireSpace(bytes:Int64,free:Double?,local:Double?,remote:Bool)throws {
        let needed=Double(max(0,bytes))
        if let free,free<needed+64*MiB{throw Failure("Destination needs "+size(needed+64*MiB)+" including a safety reserve.")}
        if remote && (local ?? 0)<needed+256*MiB {throw Failure("This mount may cache the whole transfer. Allow "+size(needed+256*MiB)+" locally for the final write. Choose an external drive or SSH worker as the final destination to avoid that write.")}
    }
}
public struct DownloadRecord:Codable,Identifiable,Sendable {
    public var id=UUID()
    public let source:ModelSource,variant:Variant,authenticated:Bool
    public var target:Place,stage:Place?
    public var status=DownloadState.queued,received:Int64=0,count=0,logs=[String](),error:String?
    public var verifiedHashes=[String:String]()
    public var stageBytes:Int64=0
    public var progress:Double {variant.bytes>0 ? min(1,Double(received)/Double(variant.bytes)):0}
    public var pausable:Bool {source != .ollama && (stage ?? target).ssh==nil && variant.files.allSatisfy(\.resumable)}
    public init(source:ModelSource,variant:Variant,target:Place,stage:Place?=nil,authenticated:Bool=false){
        self.source=source;self.variant=variant;self.target=target;self.stage=stage;self.authenticated=authenticated && source == .hub
    }
    public mutating func log(_ event:String){
        logs.append(Date().formatted(date:.omitted,time:.standard)+"  "+event)
        if logs.count>80 {logs.removeFirst(logs.count-80)}
    }
    public mutating func recover(){
        if status.working || status == .queued { status = .paused;log("Interrupted. Check the destination and resume when ready.") }
    }
    public func partial(_ asset:Asset,at place:Place)->URL{place.url.appending(path:".rb-"+id.uuidString+"-"+asset.name+".part")}
}
public struct DownloadHistory {
    let url:URL
    public init(root:URL=home.appending(path:"Library/Application Support/ResourceBridge")){
        url=root.appending(path:"downloads.json")
    }
    public func load() throws->[DownloadRecord]{
        guard FileManager.default.fileExists(atPath:url.path) else{return []}
        var records=try JSONDecoder().decode([DownloadRecord].self,from:Data(contentsOf:url))
        for i in records.indices {records[i].recover()}
        return records
    }
    public func save(_ records:[DownloadRecord])throws{
        try FileManager.default.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        try JSONEncoder().encode(records).write(to:url,options:.atomic)
    }
}
public enum FileCheck {
    static func length(_ url:URL)throws->Int64{
        var s=stat()
        if lstat(url.path,&s) != 0 {
            guard errno==ENOENT else{throw Failure("Cannot inspect the selected file.")}
            return 0
        }
        guard s.st_mode & S_IFMT == S_IFREG,s.st_nlink==1 else{throw Failure("Only ordinary files without links can be used.")}
        return s.st_size
    }
    public static func digest(_ file:URL,bytes:Int64,sha:String?) throws->String {
        guard try length(file)==bytes else{throw Failure("File length differs from the manifest.")}
        let h=try FileHandle(forReadingFrom:file);defer{try? h.close()}
        var sum=SHA256(),read:Int64=0
        while let data=try h.read(upToCount:1024*1024),!data.isEmpty {
            try Task.checkCancellation()
            read+=Int64(data.count)
            guard read<=bytes else{throw Failure("File grew during verification.")}
            sum.update(data:data)
        }
        let actual=sum.finalize().map{String(format:"%02x",$0)}.joined()
        guard read==bytes,sha==nil || sha==actual else {throw Failure("SHA-256 verification failed. The file was retained for inspection. Choose a new destination or start a fresh download.")}
        return actual
    }
    static func finalize(_ partial:URL,_ final:URL,bytes:Int64,hash:String)throws{
        if renamex_np(partial.path,final.path,UInt32(RENAME_EXCL))==0{return}
        guard !FileManager.default.fileExists(atPath:final.path), Volume(url:final.deletingLastPathComponent()).remote else{throw Failure("The destination exists or the volume refused exclusive rename. Partial retained.")}
        // macOS WebDAV may reject RENAME_EXCL. Never fall back to a replacing rename.
        guard (Sample().diskFree ?? 0)>Double(bytes)+256*MiB else{throw Failure("WebDAV requires a second write. Free space for "+size(Double(bytes)+256*MiB)+" and retry. Verified partial retained.")}
        let reader=try FileHandle(forReadingFrom:partial)
        defer{try? reader.close()}
        var first=stat()
        guard fstat(reader.fileDescriptor,&first)==0 else{throw Failure("Could not identify verified partial.")}
        let fd=open(final.path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600)
        guard fd>=0 else{throw Failure("Provider refused exclusive creation. Verified partial retained.")}
        let writer=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        defer{try? writer.close()}
        while let chunk=try reader.read(upToCount:1024*1024),!chunk.isEmpty{
            try Task.checkCancellation()
            try writer.write(contentsOf:chunk)
        }
        try writer.close()
        _=try digest(final,bytes:bytes,sha:hash)
        var current=stat()
        if lstat(partial.path,&current)==0,first.st_dev==current.st_dev,first.st_ino==current.st_ino,partial.lastPathComponent.hasPrefix(".rb-"){_ = unlink(partial.path)}
    }
}
public enum TransferEvent:Sendable {
    case state(DownloadState,String),progress(Int64,Int),staged(Int64),hash(String,String)
}
public typealias DownloadEventHandler = @Sendable (TransferEvent)->Void
