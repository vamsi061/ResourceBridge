import Foundation
import Darwin

/// Runs one job. Partial paths belong to one record. A completed file is never replaced.
public struct DownloadEngine {
    public init(){}
    public func run(_ job:DownloadRecord,workers:[Worker]=[],verifyOnly:Bool=false,events:@escaping DownloadEventHandler)async throws{
        guard !job.variant.files.isEmpty,job.variant.files.count<=512,job.variant.files.allSatisfy({Asset.validName($0.name) && $0.bytes>0 && $0.bytes<10_000_000_000_000}) else{throw Failure("Unusable download manifest.")}
        events(.state(.checking,"Validating destination and required space"))
        if job.source == .ollama {try await OllamaStore.pull(job,verifyOnly:verifyOnly,events:events);return}
        let primary=verifyOnly ? job.target : job.stage ?? job.target
        if let stage=job.stage,stage.id==job.target.id || job.target.ssh != nil{throw Failure("Choose separate storage for staging and a mounted final destination.")}
        var remote:SSHStorage?
        if let id=primary.ssh{
            guard let worker=workers.first(where:{$0.enabled && $0.id==id && !$0.windows}) else{throw MissingDestination()}
            let h=try await SSHService().inspect(worker)
            guard h.id==primary.hostID else{throw MissingDestination()}
            if !verifyOnly && (h.space ?? 0)<Double(job.variant.bytes)+64*MiB {throw Failure("Insufficient verified space on the SSH worker.")}
            remote=SSHStorage(worker:worker)
        }else{
            try primary.validate()
            if !verifyOnly{
                var needs:Int64=0
                for file in job.variant.files {
                    let final=primary.url.appending(path:file.name)
                    if !FileManager.default.fileExists(atPath:final.path) {
                        let part=try FileCheck.length(job.partial(file,at:primary))
                        needs+=max(0,file.bytes-part)
                    }
                }
                try primary.check(bytes:primary.tele ? job.variant.bytes:needs)
            }
        }
        if job.stage != nil && !verifyOnly{try job.target.validate()}
        var base:Int64=0
        for (index,asset) in job.variant.files.enumerated(){
            try Task.checkCancellation()
            let done=base,expected=asset.sha ?? job.verifiedHashes[asset.name]
            let progress:@Sendable(Int64)->Void={n in
                events(.progress(done+n,index))
                if job.stage != nil && !verifyOnly {events(.staged(done+n))}
            }
            let final=primary.url.appending(path:asset.name)
            let hash:String
            if let remote {
                hash=try await remote.fetch(asset,job:job,expected:expected,verifyOnly:verifyOnly,progress:progress,events:events)
            }else if verifyOnly || FileManager.default.fileExists(atPath:final.path){
                guard let expected else {throw Failure("A file with this name already exists. Choose another folder to avoid overwriting it.")}
                events(.state(.verifying,"Verifying existing file \(index+1)"))
                hash=try FileCheck.digest(final,bytes:asset.bytes,sha:expected)
            }else{
                let part=job.partial(asset,at:primary)
                let offset=try FileCheck.length(part)
                guard offset<=asset.bytes else{throw Failure("Partial file is larger than the published size.")}
                if offset<asset.bytes {
                    events(.state(.downloading,offset>0 ? "Requesting range at byte \(offset)" : "Downloading file \(index+1) of \(job.variant.files.count)"))
                    let transfer=HTTPTransfer(file:asset,place:primary,part:part,offset:offset,onProgress:progress)
                    do{try await transfer.start(authenticated:job.authenticated)}
                    catch{
                        if Task.isCancelled {throw CancellationError()}
                        try primary.validate()
                        throw error
                    }
                }
                try Task.checkCancellation()
                events(.state(.verifying,asset.sha==nil ? "Checking length and recording a local SHA-256":"Comparing SHA-256 with the published digest"))
                hash=try FileCheck.digest(part,bytes:asset.bytes,sha:expected)
                try primary.validate()
                try Task.checkCancellation()
                try FileCheck.finalize(part,final,bytes:asset.bytes,hash:hash)
            }
            events(.hash(asset.name,hash))
            if job.stage != nil && !verifyOnly{
                events(.staged(done+asset.bytes))
                let destination=job.target.url.appending(path:asset.name)
                try job.target.validate()
                if !FileManager.default.fileExists(atPath:destination.path) {
                    try job.target.check(bytes:asset.bytes)
                    events(.state(.transferring,"Copying verified file \(index+1) from staging"))
                    let partial=job.partial(asset,at:job.target)
                    if let remote {
                        try await remote.read(asset,into:partial,place:job.target,progress:progress)
                    }else{
                        try Self.copy(final,into:partial,place:job.target,expected:asset.bytes,progress:progress)
                    }
                    events(.state(.verifying,"Re-reading the destination before publishing"))
                    _=try FileCheck.digest(partial,bytes:asset.bytes,sha:hash)
                    try job.target.validate()
                    try FileCheck.finalize(partial,destination,bytes:asset.bytes,hash:hash)
                }else{_=try FileCheck.digest(destination,bytes:asset.bytes,sha:hash)}
            }
            base+=asset.bytes;events(.progress(base,index+1))
        }
    }
    static func copy(_ source:URL,into part:URL,place:Place,expected:Int64,progress:@Sendable (Int64)->Void)throws{
        let h=try FileHandle(forReadingFrom:source)
        defer{try? h.close()}
        try receive(h,into:part,place:place,expected:expected,progress:progress)
    }
    static func receive(_ source:FileHandle,into part:URL,place:Place,expected:Int64,progress:@Sendable (Int64)->Void)throws{
        let offset=try FileCheck.length(part)
        guard offset<=expected else{throw Failure("Invalid staging partial.")}
        let fd=open(part.path,O_CREAT|O_NOFOLLOW|O_RDWR,0o600)
        guard fd>=0 else{throw Failure("Provider did not allow creating a partial file.")}
        let out=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        defer{try? out.close()}
        var st=stat()
        guard fstat(fd,&st)==0,st.st_mode & S_IFMT==S_IFREG,st.st_size==offset,st.st_nlink==1,st.st_uid==getuid() else{throw Failure("Destination partial changed.")}
        var n:Int64=0,last=Date.distantPast
        while n<expected{
            try Task.checkCancellation()
            let check=n<offset
            let wanted=min(1024*1024,Int((check ? offset:expected)-n))
            guard let data=try source.read(upToCount:wanted),!data.isEmpty else{throw Failure("Staging transfer was interrupted.")}
            if check {
                guard try out.read(upToCount:data.count)==data else {throw Failure("Destination partial differs from the verified source.")}
            }else{try out.write(contentsOf:data)}
            n+=Int64(data.count)
            if Date().timeIntervalSince(last)>0.3{
                try place.validate()
                if place.tele && (Sample().diskFree ?? 0)<256*MiB {throw Failure("Local staging reserve reached.")}
                last=Date();progress(n)
            }
        }
        try out.close()
    }
}

/// Only generated job IDs, numeric offsets and strictly validated leaf names reach the remote shell.
struct SSHStorage {
    let worker:Worker
    func command(_ script:String)throws->Job{
        var job=try worker.job(.probe)
        job.arguments.removeLast()
        job.arguments.append("set -eu; umask 077; cd \"$HOME\"; "+script)
        return job
    }
    func safeName(_ file:Asset)throws->String{
        guard file.name.wholeMatch(of:#/[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,199}/#) != nil else{throw Failure("This name is unsupported by the SSH provider.")}
        return file.name
    }
    func process(_ script:String)throws->Process{
        let job=try command(script)
        let p=Process()
        p.executableURL=URL(fileURLWithPath:job.executable);p.arguments=job.arguments
        p.standardError=FileHandle.nullDevice;p.standardOutput=FileHandle.nullDevice;p.standardInput=FileHandle.nullDevice
        return p
    }
    func finish(_ p:Process)async throws{
        let start=Date()
        while p.isRunning {
            try Task.checkCancellation()
            guard Date().timeIntervalSince(start)<45 else{throw Failure("SSH did not confirm completion. Retry to inspect the saved partial.")}
            try await Task.sleep(for:.milliseconds(100))
        }
    }
    func fetch(_ file:Asset,job:DownloadRecord,expected:String?,verifyOnly:Bool,progress:@escaping @Sendable(Int64)->Void,events:DownloadEventHandler)async throws->String{
        let name=try safeName(file)
        let path="models/"+name
        let partial="models/.rb-"+job.id.uuidString+"-"+name+".part"
        let runner=SystemRunner()
        let check="test ! -L models; test ! -L \(path); test ! -L \(partial); "
        let info=try await runner.run(command(check+"if test -f \(path); then echo final; elif test -f \(partial); then stat -c %s \(partial); else echo 0; fi"),timeout:25).trimmingCharacters(in:.whitespacesAndNewlines)
        let existing=info=="final"
        if existing && expected==nil{throw Failure("The remote file already exists with no known digest.")}
        if !existing {
            guard !verifyOnly,let offset=Int64(info),offset>=0,offset<=file.bytes else{throw Failure("Remote file is missing or changed.")}
            if offset<file.bytes {
                let place=job.stage ?? job.target
                let pipe=Pipe()
                let p=try process(check+"mkdir -p models; if test -e \(partial); then test -f \(partial); test $(stat -c %h \(partial)) = 1; test $(stat -c %s \(partial)) = \(offset); fi; exec cat >> \(partial)")
                p.standardInput=pipe
                try p.run()
                defer{try? pipe.fileHandleForWriting.close();if p.isRunning{p.terminate()}}
                let transfer=HTTPTransfer(file:file,place:place,part:place.url,offset:offset,onProgress:progress)
                transfer.remoteSink=pipe.fileHandleForWriting
                events(.state(.downloading,"Streaming to the selected SSH worker"))
                try await transfer.start(authenticated:job.authenticated)
                try await finish(p)
                guard p.terminationStatus==0 else{throw MissingDestination()}
            }
        }
        let source=existing ? path:partial
        events(.state(.verifying,"Checking file length and SHA-256 on the worker"))
        let raw=try await runner.run(command(check+"test $(stat -c %s \(source)) = \(file.bytes); sha256sum \(source)"),timeout:3600)
        guard let hash=raw.split(separator:" ").first.map(String.init),hash.wholeMatch(of:#/[a-f0-9]{64}/#) != nil,expected==nil || expected==hash else{throw Failure("Remote SHA-256 mismatch. Partial retained.")}
        if !existing {_=try await runner.run(command(check+"ln \(partial) \(path) && unlink \(partial)"),timeout:20)}
        return hash
    }
    func read(_ asset:Asset,into part:URL,place:Place,progress:@escaping @Sendable(Int64)->Void)async throws{
        let pipe=Pipe(),p=try process("exec cat models/"+(try safeName(asset)))
        p.standardOutput=pipe
        try p.run()
        defer{if p.isRunning{p.terminate()}}
        try await withTaskCancellationHandler{
            try DownloadEngine.receive(pipe.fileHandleForReading,into:part,place:place,expected:asset.bytes,progress:progress)
            try await finish(p)
            guard p.terminationStatus==0 else{throw MissingDestination()}
        }onCancel:{if p.isRunning{p.terminate()}}
    }
}
