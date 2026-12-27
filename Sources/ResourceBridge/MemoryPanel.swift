import BridgeCore
import SwiftUI

extension Workspace {
    var reading:DeviceMemory{
        var map=[Int:WorkerLimit]()
        for (id,port) in ports {
            if let info=hosts[id],Date().timeIntervalSince(info.date)<85,selectedPorts.contains(port){
                map[port]=WorkerLimit(info.id,info.free)
            }
        }
        return DeviceMemory(devices:devices,external:external,managed:map,age:checkedAt.map{sample.id.timeIntervalSince($0).clampedAge} ?? .infinity)
    }
    var remainingNow:Double?{
        guard session != nil,let starting=before,metrics.buffers>0 else{return nil}
        return max(0,starting-metrics.buffers)
    }
    var activeMemory:Double? {session == nil ? reading.total : remainingNow}
    func sampleProcess(){
        if let pid=session?.pid,let current=Sample.residentBytes(pid:pid){
            resident=current;peak=max(peak ?? 0,current)
        }
    }
}
extension Double{
    fileprivate var clampedAge:Double{max(0,self)}
}
struct MemoryPanel:View {
    @Bindable var state:Workspace
    var running:Bool {state.session != nil}
    var memory:DeviceMemory {running ? state.sessionMemory:state.reading}
    var body:some View{
        Panel{
            HStack(alignment:.top){
                VStack(alignment:.leading,spacing:6){
                    Label("Total Available Inference Memory",systemImage:"memorychip").font(.headline)
                    HStack(alignment:.firstTextBaseline,spacing:9){
                        Text(memory.total.map{size($0,precision:2)} ?? "Unavailable").font(.system(size:31,weight:.bold,design:.rounded)).monospacedDigit()
                        if let total=memory.total {Text("\(Int(total/MiB)) MiB").font(.callout).foregroundStyle(.secondary)}
                    }
                }
                Spacer()
                VStack(alignment:.trailing,spacing:8){
                    if running{Badge("Before loading",.violet)}
                    else if state.discovering {Badge("Refreshing",.bridge)}
                    else if memory.stale || memory.total==nil {Badge("Stale or unavailable",.orange)}
                    else if let checked=state.checkedAt {Badge("Checked "+checked.formatted(date:.omitted,time:.standard),.aqua)}
                    Button("Manage devices",systemImage:"slider.horizontal.3"){state.page = .cluster}.controlSize(.small)
                }
            }
            if let total=memory.total,total>0{
                GeometryReader{g in
                    HStack(spacing:0){ForEach(memory.slices){d in
                        Rectangle().fill((d.remote ? Color.aqua:Color.bridge).gradient)
                            .frame(width:g.size.width*d.free/total)
                            .help(d.id+" • "+size(d.free,precision:2))
                    }}
                }.frame(height:11).clipShape(Capsule())
                HStack(spacing:20){
                    ForEach(memory.slices){d in
                        HStack(spacing:6){Circle().fill(d.remote ? Color.aqua:Color.bridge).frame(width:8,height:8)
                            Text(d.id).fontWeight(.medium)
                            Text(size(d.free,precision:2)).monospacedDigit().foregroundStyle(.secondary)}
                    }
                    Spacer()
                    Text("RPC devices  \(memory.slices.filter(\.remote).count)").foregroundStyle(.secondary)
                }.font(.callout)
            }else if !state.deviceError.isEmpty {Hint(state.deviceError)}
            if running{
                Divider()
                HStack{
                    Text("Model buffers  "+size(state.metrics.allocations.isEmpty ? nil:state.metrics.allocations.values.reduce(0,+)))
                    Spacer()
                    Text("KV  "+size(state.metrics.kvBuffers.isEmpty ? nil:state.metrics.kvBuffers.values.reduce(0,+)))
                    Spacer()
                    Text("Est. remaining  "+size(state.remainingNow,precision:2))
                }.font(.callout.monospacedDigit())
            }else{
                Hint("Device reports include shared Metal memory. Managed workers are capped by probed host limits. This total is separate from installed RAM.")
            }
        }
    }
}
struct PlanningPanel:View {
    @Bindable var state:Workspace
    let model:Model
    var estimate:RunEstimate{
        RunEstimate(bytes:model.bytes,header:model.header,plan:state.prefs.plan,memory:state.reading,hostFree:state.sample.available)
    }
    var body:some View{
        let e=estimate
        Panel{
            HStack{
                Label("Resource estimate",systemImage:"chart.bar").font(.headline)
                Spacer()
                Badge(e.verdict,e.verdict=="May fit" ? .aqua:.orange)
            }
            HStack(alignment:.top,spacing:24){
                VStack(spacing:10){
                    Detail("Weights • "+model.quant,size(e.weights))
                    Detail("KV cache • \(state.prefs.plan.context) tokens",size(e.kv))
                    Detail("Runtime reserve",size(e.reserve))
                    Detail("Estimated total",size(e.needed))
                }
                Divider()
                VStack(spacing:10){
                    Detail("Local available",size(state.reading.local,precision:2))
                    Detail("Remote available",size(state.reading.remote,precision:2))
                    Detail("Combined",size(state.memoryBudget,precision:2))
                    Detail("Estimated remaining",e.remaining.map{$0<0 ? size(-$0)+" short":size($0)} ?? "Unknown")
                }
            }
            HStack{
                Text("Projected weights").foregroundStyle(.secondary)
                Spacer()
                ForEach(e.placement.keys.sorted(),id:\.self){id in Badge(id+" • "+size(e.placement[id]),id.hasPrefix("RPC") ? .aqua:.bridge)}
            }
            HStack {
                Text("Batch size")
                TextField("Default",value:Binding(get:{state.prefs.plan.batch ?? 512},set:{state.prefs.plan.batch=$0}),format:.number.grouping(.never)).frame(width:85)
                Spacer()
                if let ext=state.external{
                    Button("Detach RPC \(String(ext))"){state.external=nil;state.discover()}
                }else{
                    ForEach(state.prefs.workers.filter{state.ports[$0.id] != nil}){w in
                        Toggle(w.name,isOn:Binding(get:{!state.excluded.contains(w.id)},set:{use in
                            if use{state.excluded.remove(w.id)}else{state.excluded.insert(w.id)}
                            state.discover()
                        }))
                    }
                }
                Button("Manage workers"){state.page = .cluster}
            }
            Hint("Approximate layer placement. "+(model.header.layers==nil ? "Layer count unavailable. Using 99 as the full-offload reference. ":"")+(model.header.kvBytes==nil ? "Cache estimate assumes 256 KiB per token.":"Cache estimate assumes FP16 keys and values."))
        }
    }
}
struct BenchmarkPanel:View{
    @Bindable var state:Workspace
    var metrics:Metrics{state.metrics}
    var body:some View{
        Panel{
            HStack{
                Label(state.session==nil ? "Benchmark summary":"Live benchmark",systemImage:"gauge.with.dots.needle.67percent").font(.headline)
                Spacer()
                Badge(state.verified ? "Distributed run verified":state.activeDevices.contains(where:\.remote) ? "Distribution unverified":"Local run",state.verified ? .aqua:.secondary)
            }
            HStack(alignment:.top,spacing:22){
                VStack(spacing:9){
                    Detail("Before loading",size(state.before,precision:2))
                    Detail("After loading • estimate",size(state.after,precision:2))
                    Detail("Peak server RSS",size(state.peak))
                    Detail("Offloaded layers",metrics.offload ?? "Unavailable")
                }
                Divider()
                VStack(spacing:9){
                    Detail("Prompt",speed(metrics.promptSpeed))
                    Detail("Generation",speed(metrics.speed))
                    Detail("Average generation",speed(metrics.average))
                    Detail("Elapsed",Duration.seconds(max(0,(state.stopped ?? state.sample.id).timeIntervalSince(state.began ?? state.sample.id))).formatted(.time(pattern:.hourMinuteSecond)))
                }
            }
            if state.session != nil {
                HStack{
                    Badge(state.healthy ? "Endpoint healthy":"Awaiting server",state.healthy ? .aqua:.orange)
                    Text("Server RSS  "+size(state.resident)).font(.callout)
                    Spacer()
                    Text("RPC in run  \(state.activeDevices.filter(\.remote).count)").font(.callout)
                }
            }
            if let error=state.sessionError {Hint(error)}
            ForEach(Array(metrics.warnings.enumerated()),id:\.offset){_,item in Hint(item)}
            Hint("Peak RSS is sampled on this Mac. Remaining device memory subtracts reported model and KV buffers from the pre-load snapshot. Other runtime allocations can reduce it further.")
        }
    }
    func speed(_ value:Double?)->String{value.map{$0.formatted(.number.precision(.fractionLength(2)))+" tok/s"} ?? "Unavailable"}
}
