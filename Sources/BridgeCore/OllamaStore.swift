import Foundation

private final class LoopbackOnly:NSObject,URLSessionTaskDelegate {
    func urlSession(_ session:URLSession,task:URLSessionTask,willPerformHTTPRedirection response:HTTPURLResponse,newRequest request:URLRequest,completionHandler:@escaping (URLRequest?)->Void){completionHandler(nil)}
}
public struct OllamaStore {
    struct Registry:Decodable {
        struct Layer:Decodable{var digest:String,size:Int64,mediaType:String?}
        var layers:[Layer],config:Layer
    }
    struct Status:Decodable {
        var status:String?,digest:String?,total:Int64?,completed:Int64?,error:String?
    }
    static let client=URLSession(configuration:WebPolicy.config,delegate:LoopbackOnly(),delegateQueue:nil)
    public static func identifier(_ raw:String)throws->(String,String,String){
        let name=raw.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        guard let m=name.wholeMatch(of:#/(?:(?:([a-z0-9][a-z0-9_-]*))/)?([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?/#) else{throw Failure("Enter an Ollama name such as gemma3:1b.")}
        return (m.1.map(String.init) ?? "library",String(m.2),m.3.map(String.init) ?? "latest")
    }
    public static func manifest(_ name:String) async throws->Variant {
        let (owner,model,tag)=try identifier(name)
        let url=URL(string:"https://registry.ollama.ai/v2/\(owner)/\(model)/manifests/\(tag)")!
        let (data,response)=try await WebPolicy.web.data(for:WebPolicy.request(url))
        _=try WebPolicy.check(response)
        let r=try JSONDecoder().decode(Registry.self,from:data)
        var seen=Set<String>()
        let files=try (r.layers+[r.config]).filter{seen.insert($0.digest).inserted}.map{layer in
            guard layer.digest.hasPrefix("sha256:") else{throw Failure("Unknown registry digest type.")}
            return try Asset(name:layer.digest.replacingOccurrences(of:":",with:"-"),url:url,bytes:layer.size,sha:String(layer.digest.dropFirst(7)))
        }
        guard !files.isEmpty,files.count<=512 else{throw Failure("No valid Ollama layers.")}
        return Variant(title:(owner=="library" ? "":owner+"/")+model+":"+tag,files:files)
    }
    /// Only the model directory is extracted. The process environment is never returned or logged.
    public static func activeRoot() async throws->URL {
        let runner=SystemRunner()
        let raw=try await runner.run(Job("/usr/sbin/lsof",["-nP","-tiTCP:11434","-sTCP:LISTEN"]),timeout:5)
        guard let pid=Int(raw.trimmingCharacters(in:.whitespacesAndNewlines)) else{throw Failure("Cannot identify the local Ollama server.")}
        let info=try await runner.run(Job("/bin/ps",["eww","-p",String(pid),"-o","command="]),timeout:5)
        guard info.contains("ollama serve") else{throw Failure("Could not verify that Ollama owns port 11434.")}
        if let match=info.firstMatch(of:#/(?:^| )OLLAMA_MODELS=(.+?)(?= [A-Za-z_][A-Za-z0-9_]*=|\n|$)/#),match.1.hasPrefix("/") {
            return URL(fileURLWithPath:String(match.1),isDirectory:true)
        }
        guard info.contains(" HOME="+home.path+" "),!info.contains("OLLAMA_MODELS=") else{throw Failure("Ollama’s model root is unconfirmed. Check OLLAMA_MODELS.")}
        return home.appending(path:".ollama/models")
    }
    public static func root(for place:Place)throws->URL{
        guard place.ssh==nil else{throw Failure("Ollama pulls require a mounted model store. Select a mounted directory or use Hugging Face for SSH.")}
        if place.tele {
            let existing=home.appending(path:".ollama-tdrive/models")
            guard existing.appending(path:"blobs").resolvingSymlinksInPath().path==place.url.appending(path:"ollama/models/blobs").path else{throw Failure("The TDrive Ollama link does not resolve to the selected mount. Review it in Storage before pulling.")}
            return existing
        }
        if place.url.path==home.appending(path:"models").path{return home.appending(path:".ollama/models")}
        return place.url.appending(path:"Ollama/models")
    }
    static func tagURL(_ title:String,root:URL)throws->URL{
        let (owner,name,tag)=try identifier(title)
        return root.appending(path:"manifests/registry.ollama.ai/\(owner)/\(name)/\(tag)")
    }
    static func listed(_ title:String,base:URL) async throws->Bool{
        let (data,r)=try await client.data(from:base.appending(path:"api/tags"))
        guard (r as? HTTPURLResponse)?.statusCode==200,let obj=try JSONSerialization.jsonObject(with:data) as? [String:Any],let models=obj["models"] as? [[String:Any]] else{throw Failure("Ollama did not return a model list.")}
        return models.contains{($0["name"] as? String)==title}
    }
    static func start(_ root:URL,port:Int)throws->Process{
        guard let path=["/usr/local/bin/ollama","/opt/homebrew/bin/ollama","/Applications/Ollama.app/Contents/Resources/ollama"].first(where:FileManager.default.isExecutableFile(atPath:)) else{throw Failure("Ollama CLI not found.")}
        let p=Process()
        p.executableURL=URL(fileURLWithPath:path);p.arguments=["serve"]
        p.environment=["HOME":home.path,"PATH":"/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin","OLLAMA_HOST":"127.0.0.1:\(port)","OLLAMA_MODELS":root.path,"OLLAMA_NOPRUNE":"true","OLLAMA_NO_CLOUD":"1"]
        p.standardOutput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice;p.standardInput=FileHandle.nullDevice
        try p.run()
        return p
    }
    public static func verify(_ model:Variant,root:URL,events:DownloadEventHandler)throws {
        let tag=try tagURL(model.title,root:root)
        let manifest=try JSONDecoder().decode(Registry.self,from:Data(contentsOf:tag))
        let items=manifest.layers+[manifest.config]
        let requested=Set(model.files.map{"sha256:"+($0.sha ?? "")})
        for extra in items where !requested.contains(extra.digest){
            guard extra.mediaType=="application/vnd.docker.distribution.manifest.v2+json",
                extra.digest.wholeMatch(of:#/sha256:[a-f0-9]{64}/#) != nil else{throw Failure("Unrecognized additional model layer.")}
            _=try FileCheck.digest(root.appending(path:"blobs/"+extra.digest.replacingOccurrences(of:":",with:"-")),bytes:extra.size,sha:String(extra.digest.dropFirst(7)))
        }
        let expected=Set(items.map{$0.digest}).intersection(requested)
        guard expected==Set(model.files.map{"sha256:"+($0.sha ?? "")}) else{throw Failure("The local tag and requested manifest differ. Existing files were preserved.")}
        var bytes:Int64=0
        for (i,file) in model.files.enumerated(){
            let url=root.appending(path:"blobs/"+file.name)
            _=try FileCheck.digest(url,bytes:file.bytes,sha:file.sha)
            bytes+=file.bytes;events(.progress(bytes,i+1))
        }
    }
    public static func pull(_ record:DownloadRecord,verifyOnly:Bool,events:@escaping DownloadEventHandler)async throws{
        guard record.stage==nil else{throw Failure("Ollama manages its own staging. Choose its final model store directly.")}
        let place=record.target,model=record.variant
        try place.validate()
        let root=try root(for:place)
        let fm=FileManager.default
        let blobs=root.appending(path:"blobs")
        let tag=try tagURL(model.title,root:root)
        if !place.tele {
            guard root.standardizedFileURL.path==root.resolvingSymlinksInPath().path,blobs.standardizedFileURL.path==blobs.resolvingSymlinksInPath().path else{throw Failure("The selected Ollama store redirects files elsewhere. Select its real destination.")}
        }
        guard tag.resolvingSymlinksInPath().path==tag.standardizedFileURL.path else{throw Failure("Manifest directory redirects outside the selected store.")}
        if fm.fileExists(atPath:tag.path) || verifyOnly {
            events(.state(.verifying,"Checking existing manifest and layers without overwriting them"))
            try verify(model,root:root,events:events);return
        }
        try place.check(bytes:model.bytes)
        guard !place.tele || fm.isWritableFile(atPath:blobs.path) else{throw MissingDestination()}
        let current=try? await activeRoot()
        let managed=current?.standardizedFileURL.path != root.standardizedFileURL.path
        let port=managed ? try Loopback.available():11434
        let base=URL(string:"http://127.0.0.1:\(port)")!
        var process:Process?
        defer{if let process,process.isRunning{process.terminate()}}
        if managed {
            events(.state(.checking,"Starting an isolated loopback Ollama server for the selected store"))
            process=try start(root,port:port)
            for _ in 0..<50{
                try Task.checkCancellation()
                guard process?.isRunning==true else{throw Failure("Ollama could not open the chosen store. No fallback was attempted.")}
                if (try? await listed(model.title,base:base)) != nil {break}
                try await Task.sleep(for:.milliseconds(200))
            }
        }
        guard try await !listed(model.title,base:base),!fm.fileExists(atPath:tag.path) else{throw Failure("Tag already exists. Verify the local model instead.")}
        guard try await manifest(model.title).files==model.files else{throw Failure("Registry changed. Inspect this model again.")}
        if !managed {guard try await activeRoot().standardizedFileURL.path==root.standardizedFileURL.path else{throw MissingDestination()}}
        try place.validate()
        guard fm.isWritableFile(atPath:root.path),!fm.fileExists(atPath:blobs.path) || fm.isWritableFile(atPath:blobs.path) else{throw Failure("The model store is not writable.")}
        var req=URLRequest(url:base.appending(path:"api/pull"),timeoutInterval:120)
        req.httpMethod="POST";req.setValue("application/json",forHTTPHeaderField:"Content-Type")
        req.httpBody=try JSONSerialization.data(withJSONObject:["model":model.title,"stream":true])
        events(.state(.downloading,"Pulling verified registry layers"))
        let (lines,response)=try await client.bytes(for:req)
        guard (response as? HTTPURLResponse)?.statusCode==200 else{throw Failure("Ollama refused the pull. Check access and storage paths.")}
        var success=false,progress=[String:Int64](),check=Date.distantPast
        for try await line in lines.lines {
            try Task.checkCancellation()
            if Date().timeIntervalSince(check)>1 {
                try place.validate();check=Date()
                if place.tele && (Sample().diskFree ?? 0)<256*MiB {throw Failure("Local cache reserve reached.")}
            }
            guard let item=try? JSONDecoder().decode(Status.self,from:Data(line.utf8)) else{continue}
            if let error=item.error {throw Failure(error.contains("space left") ? "Ollama ran out of staging space.":"Ollama reported a pull error. Check registry access and filesystem support.")}
            if let digest=item.digest,let file=model.files.first(where:{"sha256:"+($0.sha ?? "")==digest}),let n=item.completed {
                progress[digest]=min(file.bytes,max(0,n))
                events(.progress(progress.values.reduce(0,+),model.files.filter{progress["sha256:"+($0.sha ?? "")]==$0.bytes}.count))
            }
            if item.status=="success"{success=true}
        }
        guard success,try await listed(model.title,base:base) else{throw Failure("Pull ended before Ollama confirmed the new tag.")}
        events(.state(.verifying,"Confirming Ollama list and SHA-256 for every layer"))
        try verify(model,root:root,events:events)
    }
}
