import Foundation
import Testing
@testable import BridgeCore

private func files(_ body:(URL)throws->Void)throws {
    let folder=FileManager.default.temporaryDirectory.appending(path:UUID().uuidString)
    try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true)
    defer{try? FileManager.default.removeItem(at:folder)}
    try body(folder)
}
private let url=URL(string:"https://example.org/model.gguf")!
private let digest="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
private func mockListing(_ names:[String])throws->Data{
    let siblings=names.map{["rfilename":$0,"size":1234,"lfs":["sha256":digest]] as [String:Any]}
    return try JSONSerialization.data(withJSONObject:["sha":String(repeating:"a",count:40),"siblings":siblings])
}
private func response(_ code:Int,_ range:String,_ tag:String="\"123\"") -> HTTPURLResponse{
    HTTPURLResponse(url:url,statusCode:code,httpVersion:nil,headerFields:["Content-Range":range,"ETag":tag])!
}
@Test func groupsPinnedShardsAndQuantization()throws{
    let names=["A-IQ3_M-00002-of-00002.gguf","A-IQ3_M-00001-of-00002.gguf","A-Q5_K_M.gguf","README.md","mmproj-f16.gguf"]
    let r=try HubReference("https://huggingface.co/demo/weights/blob/main/"+names[0])
    let variants=try ModelLookup.parseHub(mockListing(names),reference:r)
    #expect(variants.count==1)
    #expect(variants[0].files.count==2)
    #expect(variants[0].files[0].name==names[1])
    #expect(variants[0].bytes==2468)
    #expect(variants[0].quant=="IQ3_M")
    #expect(variants[0].files[0].sha==digest)
    #expect(!variants[0].files[0].url.path.contains("/main/"))
}
@Test func incompleteRemoteSetRejected()throws{
    let ref=try HubReference("demo/model")
    let data=try mockListing(["a-00002-of-00002.gguf","../unsafe.gguf"])
    #expect(throws:Failure.self){try ModelLookup.parseHub(data,reference:ref)}
}
@Test func rejectCredentialAndPathInjection(){
    for input in ["https://example.org/a/b","https://name:secret@huggingface.co/a/b","../name","a/b/../../resolve"]{
        #expect(throws:Failure.self){try HubReference(input)}
    }
    #expect(throws:Failure.self){try WebPolicy.request(url,authenticated:true)}
    for name in [".","../x","f/gguf","a\nb","-x","a:b"]{#expect(!Asset.validName(name))}
}
@Test func preventsRangeRestart()throws{
    let f=try Asset(name:"x.gguf",url:url,bytes:100,etag:"\"123\"")
    try ResumePolicy.validate(response(206,"bytes 40-99/100"),file:f,offset:40)
    #expect(throws:Failure.self){try ResumePolicy.validate(response(200,""),file:f,offset:40)}
    #expect(throws:Failure.self){try ResumePolicy.validate(response(206,"bytes 41-99/100"),file:f,offset:40)}
    #expect(throws:Failure.self){try ResumePolicy.validate(response(206,"bytes 40-99/100","\"changed\""),file:f,offset:40)}
    #expect(throws:Failure.self){try ResumePolicy.validate(response(416,"bytes */100"),file:f,offset:40)}
}
@Test func weakValidatorCannotResume()throws {
    let f=try Asset(name:"x.gguf",url:url,bytes:100,etag:"W/\"123\"")
    #expect(!f.resumable)
    #expect(throws:Failure.self){try ResumePolicy.validate(response(206,"bytes 40-99/100"),file:f,offset:40)}
}
@Test func hashPinnedResume()throws{
    let f=try Asset(name:"x.gguf",url:url,bytes:100,sha:digest)
    try ResumePolicy.validate(response(206,"bytes 50-99/100"),file:f,offset:50)
}
@Test func validatesHashAndLength()throws{
    try files{root in
        let f=root.appending(path:"model.gguf")
        try Data("abc".utf8).write(to:f)
        #expect(try FileCheck.digest(f,bytes:3,sha:digest)==digest)
        #expect(throws:Failure.self){try FileCheck.digest(f,bytes:4,sha:digest)}
        try Data("abd".utf8).write(to:f)
        #expect(throws:Failure.self){try FileCheck.digest(f,bytes:3,sha:digest)}
    }
}
@Test func historyResumesOnlyWithConsent()throws{
    try files{root in
        let f=try Asset(name:"x.gguf",url:url,bytes:100,sha:digest)
        var job=DownloadRecord(source:.hub,variant:Variant(title:"x",files:[f]),target:Place("Test",folder:root))
        job.status = .downloading;job.received=42
        let history=DownloadHistory(root:root)
        try history.save([job])
        let saved=try history.load()
        #expect(saved[0].status == .paused)
        #expect(saved[0].received==42)
        #expect(saved[0].partial(f,at:job.target)==job.partial(f,at:job.target))
        job.status = .cancelled;try history.save([job])
        #expect(try history.load()[0].status == .cancelled)
    }
}
@Test func disconnectAndRemount()throws{
    try files{root in
        let old=root.appending(path:"mount-one"),new=root.appending(path:"mount-two")
        try FileManager.default.createDirectory(at:old,withIntermediateDirectories:false)
        var target=Place("Test",folder:old)
        try target.validate()
        try FileManager.default.moveItem(at:old,to:new)
        #expect(throws:MissingDestination.self){try target.validate()}
        #expect(target.path==old.resolvingSymlinksInPath().path)
        target=Place("Test",folder:new)
        target.volume="changed"
        #expect(throws:MissingDestination.self){try target.validate()}
    }
}
@Test func webDAVSpaceGuard()throws{
    #expect(throws:Failure.self){try Place.requireSpace(bytes:17_000_000_000,free:nil,local:3.1*GiB,remote:true)}
    #expect(throws:Failure.self){try Place.requireSpace(bytes:5000,free:2000,local:3*GiB,remote:false)}
    try Place.requireSpace(bytes:17_000_000_000,free:40*GiB,local:3.1*GiB,remote:false)
}
@Test func stagingResumesByComparison()throws{
    try files{root in
        let f=root.appending(path:"model.gguf"),p=root.appending(path:".rb-test.part")
        try Data("abc".utf8).write(to:f);try Data("ab".utf8).write(to:p)
        try DownloadEngine.copy(f,into:p,place:Place("Test",folder:root),expected:3){_ in}
        #expect(try FileCheck.digest(p,bytes:3,sha:digest)==digest)
        #expect(throws:Failure.self){try FileCheck.finalize(p,f,bytes:3,hash:digest)}
        #expect(try Data(contentsOf:f)==Data("abc".utf8))
    }
}
@Test func registryNames()throws{
    let id=try OllamaStore.identifier("qwen3.5:4b")
    #expect(id.0=="library" && id.1=="qwen3.5" && id.2=="4b")
    #expect(throws:Failure.self){try OllamaStore.identifier("../xyz:main")}
    #expect(throws:Failure.self){try OllamaStore.identifier("x;y")}
}
private let devices=Device.parse("""
MTL0: GPU (13000 MiB, 12000 MiB free)
MTL1: Shared (13000 MiB, 12000 MiB free)
RPC0: 127.0.0.1:50001 (8100 MiB, 8000 MiB free)
RPC1: 127.0.0.1:50002 (8100 MiB, 8000 MiB free)
""")
@Test func memoryCapsAndDeduplication(){
    let cap=WorkerLimit("same",6000*MiB)
    let r=DeviceMemory(devices:devices,external:nil,managed:[50001:cap,50002:cap],age:1)
    #expect(r.local==12000*MiB)
    #expect(r.remote==6000*MiB)
    #expect(r.total==18000*MiB)
}
@Test func removeDisconnectedOrStaleWorkers(){
    let detached=DeviceMemory(devices:devices,external:nil,managed:[:],age:0)
    #expect(detached.remote==nil && detached.total==12000*MiB)
    let attached=DeviceMemory(devices:devices,external:50002,managed:[:],age:2)
    #expect(attached.total==20000*MiB)
    let stale=DeviceMemory(devices:devices,external:50002,managed:[:],age:76)
    #expect(stale.stale && stale.total==nil)
}
@Test func legacyPlanAndBatch()throws{
    var p=try JSONDecoder().decode(Plan.self,from:Data(#"{"context":2048,"layers":99,"port":8000,"split":""}"#.utf8))
    #expect(p.batch==nil)
    p.batch=1024
    let args=try p.arguments(path:"/a",ports:[],devices:[])
    #expect(args.contains("-b") && args.contains("1024"))
    p.batch=0
    #expect(throws:Failure.self){try p.arguments(path:"/a",ports:[],devices:[])}
}
@Test func compatibilityChangesWithPlan(){
    let m=DeviceMemory(devices:devices,external:50001,managed:[:],age:0)
    var p=Plan()
    p.context=1024;p.split="3,2"
    let a=RunEstimate(bytes:10*GiB,header:Header(),plan:p,memory:m,hostFree:4*GiB)
    #expect(a.verdict=="May fit")
    p.split="1,99";p.context=4096;p.batch=2048
    let b=RunEstimate(bytes:10*GiB,header:Header(),plan:p,memory:m,hostFree:4*GiB)
    #expect(b.verdict=="Adjust split" && b.needed>a.needed)
    p.layers=0
    #expect(RunEstimate(bytes:10*GiB,header:Header(),plan:p,memory:m,hostFree:4*GiB).verdict=="Host RAM low")
}
@Test func runtimeMetrics(){
    var metrics=Metrics()
    metrics.accept("MTL0 KV buffer size = 3.00 MiB\nRPC0[127.0.0.1:50001] model buffer size = 8.00 MiB\noffloaded 9/9 layers\n")
    metrics.accept("| prompt eval time = 500.00 ms / 12 tokens (41.67 ms per token, 24.00 tokens per second)\n")
    metrics.accept("| eval time = 1000.00 ms / 4 tokens (250 ms per token, 4.00 tokens per second)\n")
    #expect(metrics.buffers==11*MiB)
    #expect(metrics.speed==4 && metrics.promptSpeed==24 && metrics.average==4)
    #expect(metrics.offload=="9 of 9")
}
