import Foundation

public struct WorkerLimit {
    public let identity:String,free:Double
    public init(_ identity:String,_ free:Double){self.identity=identity;self.free=free}
}
public struct DeviceMemory {
    public struct Slice:Identifiable {
        public let id:String,remote:Bool,free:Double
    }
    public var slices:[Slice]=[]
    public var total:Double? { slices.isEmpty ? nil:slices.map(\.free).reduce(0,+) }
    public var local:Double? {slices.first{!$0.remote}?.free}
    public var remote:Double? {let nodes=slices.filter(\.remote);return nodes.isEmpty ? nil:nodes.map(\.free).reduce(0,+)}
    public var stale=false
    public init(devices:[Device],external:Int?,managed:[Int:WorkerLimit],age:TimeInterval){
        guard age>=0,age<=75 else{stale=true;return}
        if let mac=devices.first(where:{!$0.remote}) {slices.append(Slice(id:mac.id,remote:false,free:mac.free))}
        var seen=Set<String>(),budget=[String:Double](),ids=Set<String>()
        for d in devices where d.remote {
            guard let suffix=d.label.split(separator:":").last,let port=Int(suffix),d.label=="127.0.0.1:\(port)",ids.insert(d.id).inserted else{continue}
            if let external {
                guard external==port else{continue}
                slices.append(Slice(id:d.id,remote:true,free:d.free))
            }else if let cap=managed[port]{
                if budget[d.label]==nil {
                    guard seen.insert(cap.identity).inserted else{continue}
                    budget[d.label]=cap.free
                }
                let free=min(d.free,max(0,budget[d.label] ?? 0))
                budget[d.label,default:0]-=free
                slices.append(Slice(id:d.id,remote:true,free:free))
            }
        }
    }
}
public struct RunEstimate {
    public let kv:Double,reserve:Double,weights:Double,needed:Double
    public var verdict:String
    public var remaining:Double?
    public var placement:[String:Double]=[:]
    public init(bytes:Double,header:Header,plan:Plan,memory:DeviceMemory,hostFree:Double?){
        weights=bytes
        kv=Double(max(0,plan.context))*(header.kvBytes ?? 256*1024)
        reserve=max(512*MiB,bytes*0.12)+Double(max(0,(plan.batch ?? 512)-512))*128*1024
        needed=weights+kv+reserve
        verdict="Memory unknown"
        guard (128...1048576).contains(plan.context),(0...999).contains(plan.layers),(1...8192).contains(plan.batch ?? 512) else{verdict="Invalid settings";return}
        if let maxContext=header.context,plan.context>maxContext {verdict="Above training context";return}
        guard let total=memory.total,total>0 else{return}
        guard let split=try? plan.ratios(count:memory.slices.count) else{verdict="Check tensor split";return}
        let ratios=split.isEmpty ? memory.slices.map(\.free):split
        let sum=ratios.reduce(0,+)
        let offload=plan.layers==0 ? 0.0 : min(1,Double(plan.layers)/Double(max(1,header.layers ?? 99)))
        let cpu=weights*(1-offload)
        var limited=false
        for (i,device) in memory.slices.enumerated(){
            let fraction=ratios[i]/sum
            let chunk=weights*offload*fraction
            placement[device.id]=chunk
            if chunk+(kv+reserve)*fraction+(device.remote ? 0:cpu)>device.free{limited=true}
        }
        if cpu>0{placement["CPU"]=cpu}
        remaining=total-needed
        if needed>total {verdict="Insufficient memory"}
        else if cpu>(hostFree ?? 0) {verdict="Host RAM low"}
        else if limited {verdict="Adjust split"}
        else {verdict="May fit"}
    }
}
