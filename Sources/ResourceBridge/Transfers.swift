import SwiftUI
import BridgeCore

@MainActor @Observable final class Transfers {
    var jobs=[DownloadRecord]()
    var running:UUID?
    var rate:Double?
    var warning=""
    var showForm=false
    var managedRoot:URL?
    var lastTick=Date.distantPast
    var stageBaseline:Double?
    private let history:DownloadHistory
    private var task:Task<Void,Never>?
    private var requested:DownloadState?
    private var lastBytes:Int64=0
    private var lastSave=Date.distantPast
    private var enabled=true
    private var verifyNext=Set<UUID>()
    private var generation=UUID()
    private var closing=false
    init(history:DownloadHistory=DownloadHistory()){
        self.history=history
        do{jobs=try history.load()}catch{warning="Download history could not be read. The original file was preserved.";enabled=false}
    }
    func save(){
        guard enabled else{return}
        do{try history.save(jobs);lastSave=Date()}catch{warning="Download history could not be saved. Check free space."}
    }
    func add(_ record:DownloadRecord,state:Workspace,start:Bool=true){
        guard enabled else{return}
        guard !jobs.contains(where:{$0.target.id==record.target.id && $0.variant.id==record.variant.id && ![.cancelled,.failed,.completed,.disconnected].contains($0.status)}) else{warning="This variant is already in the queue.";return}
        var job=record
        job.log("Queued for "+job.target.name)
        jobs.insert(job,at:0)
        save()
        if start{pump(state)}
    }
    func cancel(_ id:UUID,pause:Bool=false){
        if running==id{requested=pause ? .paused:.cancelled;task?.cancel()}
        else if let i=jobs.firstIndex(where:{$0.id==id}) {jobs[i].status=pause ? .paused:.cancelled;jobs[i].log(jobs[i].status.rawValue);save()}
    }
    func retry(_ id:UUID,state:Workspace,verify:Bool=false){
        guard let i=jobs.firstIndex(where:{$0.id==id}),running != id else{return}
        if verify {verifyNext.insert(id)}
        jobs[i].status = .queued
        jobs[i].error=nil
        save();pump(state)
    }
    func stop(){
        closing=true
        if let running {cancel(running,pause:true)}
        for i in jobs.indices where jobs[i].status.working {jobs[i].status = .paused}
        save()
    }
    func pump(_ state:Workspace){
        guard !closing,running==nil,let i=jobs.lastIndex(where:{$0.status == .queued}) else{return}
        let record=jobs[i],workers=state.prefs.workers,verify=verifyNext.remove(record.id) != nil
        running=record.id
        let token=UUID()
        generation=token
        requested=nil;lastBytes=record.received;lastTick=Date();rate=nil
        stageBaseline=state.tele?.stagingBytes
        jobs[i].status = .checking;save()
        task=Task{
            var outcome=DownloadState.completed
            var message:String?
            let (stream,continuation)=AsyncStream<TransferEvent>.makeStream()
            let updates=Task{@MainActor in
                for await event in stream where generation==token{accept(event,id:record.id)}
            }
            do{
                try await DownloadEngine().run(record,workers:workers,verifyOnly:verify){continuation.yield($0)}
            }catch{
                outcome = error is MissingDestination ? .disconnected:.failed
                message=(error as? Failure)?.message ?? (error as? MissingDestination)?.errorDescription ?? ((error as? URLError).map{"Network error \($0.errorCode). Check the connection and retry."} ?? "Could not complete the operation. Check storage, access and the remote source.")
            }
            continuation.finish()
            await updates.value
            guard let j=jobs.firstIndex(where:{$0.id==record.id}) else{return}
            if let requested,outcome != .completed {outcome=requested;message=nil}
            jobs[j].status=outcome;jobs[j].error=message
            jobs[j].log(message ?? outcome.rawValue)
            if outcome == .completed {
                jobs[j].received=record.variant.bytes;jobs[j].count=record.variant.files.count
                if record.target.ssh==nil {
                    let path=record.target.path
                    if record.source != .ollama && !record.target.tele && !state.prefs.folders.contains(path) && path != home.appending(path:"models").path {state.prefs.folders.append(path)}
                    state.index()
                }else if let worker=workers.first(where:{$0.id==record.target.ssh}){state.indexSSH(worker)}
            }
            save();rate=nil;running=nil;task=nil
            state.scanStorage();pump(state)
        }
    }
    func accept(_ event:TransferEvent,id:UUID){
        guard let i=jobs.firstIndex(where:{$0.id==id}) else{return}
        switch event{
        case .state(let status,let text):
            jobs[i].status=status;jobs[i].log(text)
            lastTick=Date();lastBytes=jobs[i].received;rate=nil
        case .progress(let n,let count):
            let dt=Date().timeIntervalSince(lastTick)
            if dt>=0.3 || n<lastBytes {
                let next=Double(n-lastBytes)/max(dt,0.001)
                rate=next>0 ? (rate.map{$0*0.6+next*0.4} ?? next):nil
                lastTick=Date();lastBytes=n
            }
            jobs[i].received=n;jobs[i].count=count
        case .staged(let n):jobs[i].stageBytes=n
        case .hash(let name,let hash):jobs[i].verifiedHashes[name]=hash;jobs[i].log("SHA-256 • \(hash.prefix(16))…")
        }
        if Date().timeIntervalSince(lastSave)>1 {save()}
    }
}

extension Workspace {
    var targets:[Place]{
        var result=[Place("This Mac",folder:home.appending(path:"models"))]
        result += (tele?.mounts ?? []).map{Place("TDrive",folder:$0,tele:true)}
        result += volumes.filter{!$0.tele && $0.url.path != "/"}.map{Place($0.name,folder:$0.url)}
        var known=Set(result.map(\.path))
        for path in prefs.folders {
            let folder=URL(fileURLWithPath:path,isDirectory:true).standardizedFileURL
            var isDirectory:ObjCBool=false
            guard FileManager.default.fileExists(atPath:folder.path,isDirectory:&isDirectory),isDirectory.boolValue,
                known.insert(folder.resolvingSymlinksInPath().standardizedFileURL.path).inserted
            else {continue}
            result.append(Place(folder.lastPathComponent,folder:folder))
        }
        for w in uniqueWorkers where !w.windows{if let h=hosts[w.id]{result.append(Place(w,info:h))}}
        return result
    }
    func available(_ place:Place)->Double?{
        if let id=place.ssh{return hosts[id]?.space}
        if place.tele{return nil}
        return Volume(url:place.url).free
    }
    func health(_ place:Place)->Bool{
        if let id=place.ssh{return hosts[id]?.id==place.hostID}
        if place.tele{return tele?.mounts.contains{$0.path==place.path}==true}
        return (try? place.validate()) != nil
    }
    func modelFor(_ job:DownloadRecord)->Model?{
        guard job.target.ssh==nil else{return nil}
        if job.source == .ollama,let root=try? OllamaStore.root(for:job.target){
            let first=job.variant.files.first?.name ?? ""
            return catalog.first{$0.path==root.appending(path:"blobs/"+first).path}
        }
        return catalog.first{$0.path==job.target.url.appending(path:job.variant.files.first?.name ?? "").path}
    }
}
