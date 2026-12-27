import SwiftUI
import BridgeCore

struct Downloads:View {
    @Bindable var state:Workspace
    @ViewState private var filter="All"
    var manager:Transfers {state.transfers}
    var records:[DownloadRecord] {
        manager.jobs.filter{j in
            switch filter {
            case "Active":return j.status.working || j.status == .queued
            case "Finished":return j.status == .completed
            case "Attention":return [.paused,.disconnected,.failed].contains(j.status)
            default:return true
            }
        }
    }
    var body:some View{
        HStack {
            Picker("Show",selection:$filter){
                ForEach(["All","Active","Attention","Finished"],id:\.self){Text($0)}
            }.labelsHidden().pickerStyle(.segmented).frame(maxWidth:365)
            Spacer()
            Button("Download Model",systemImage:"arrow.down.circle.fill"){manager.showForm=true}.buttonStyle(.borderedProminent).controlSize(.large)
        }
        HStack(spacing:12){
            Stat("In queue",String(manager.jobs.filter{$0.status == .queued || $0.status.working}.count),"One transfer at a time","arrow.down.circle")
            Stat("Transfer speed",manager.rate.map{size($0)+"/s"} ?? "—",manager.running == nil ? "No active transfer":"Measured from progress","speedometer",.aqua)
            Stat("Mac disk free",size(state.sample.diskFree),"WebDAV can use local cache","internaldrive",.orange)
        }
        if !manager.warning.isEmpty{Label(manager.warning,systemImage:"exclamationmark.triangle").foregroundStyle(.orange)}
        if records.isEmpty{
            Panel {
                ContentUnavailableView(manager.jobs.isEmpty ? "Your model downloads":"No matches",systemImage:"arrow.down.to.line.compact",description:Text("Choose a model and destination. Review the size and storage requirements before starting."))
                if manager.jobs.isEmpty {
                    HStack{Spacer();Button("Browse Hugging Face models"){manager.showForm=true};Spacer()}
                }
            }
        }
        LazyVStack(spacing:12){ForEach(records){job in DownloadRow(state:state,job:job)}}
        Hint("Pausing preserves partial files. Resume checks the source identity and byte range before appending. Completed staging copies are kept for recovery.")
    }
}

struct DownloadRow:View {
    @Bindable var state:Workspace
    let job:DownloadRecord
    @ViewState var logs=false
    var manager:Transfers {state.transfers}
    var active:Bool {manager.running==job.id}
    var tint:Color {
        switch job.status {
        case .failed,.disconnected: .orange
        case .completed: .aqua
        case .cancelled,.paused: .secondary
        default: .bridge
        }
    }
    var body:some View {
        Panel {
            HStack(spacing:12){
                Image(systemName:job.status == .completed ? "checkmark.circle.fill":"cube").font(.title2).foregroundStyle(tint).frame(width:40,height:40).background(tint.opacity(0.1),in:RoundedRectangle(cornerRadius:11))
                VStack(alignment:.leading,spacing:4){
                    Text(job.variant.title).font(.headline).lineLimit(1).truncationMode(.middle).help(job.variant.title)
                    Text(job.source.rawValue+"  ·  "+job.variant.quant+"  ·  "+job.target.name).font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Badge(job.status.rawValue,tint)
            }
            VStack(spacing:7) {
                ProgressView(value:job.progress).tint(tint)
                HStack{
                    Text(job.progress.formatted(.percent.precision(.fractionLength(1)))).fontWeight(.semibold)
                    Text(size(Double(job.received))+" of "+size(Double(job.variant.bytes)))
                    Spacer()
                    if active,let rate=manager.rate,rate>0{
                        Text(size(rate)+"/s")
                        Text(Duration.seconds(Double(max(0,job.variant.bytes-job.received))/rate).formatted(.time(pattern:.hourMinuteSecond))+" left")
                    }
                    Text("\(job.count)/\(job.variant.files.count) "+(job.source == .ollama ? "layers":"files"))
                }.font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            }
            if let reason=job.error{Label(reason,systemImage:"exclamationmark.triangle").foregroundStyle(.orange).textSelection(.enabled)}
            HStack{
                if active || job.status == .queued {
                    if job.status == .queued { Button("Start"){manager.pump(state)} }
                    if job.pausable && job.status == .downloading{Button("Pause"){manager.cancel(job.id,pause:true)}}
                    Button("Cancel",role:.destructive){manager.cancel(job.id)}
                }else if job.status == .completed {
                    Button("Verify model",systemImage:"checkmark.shield"){manager.retry(job.id,state:state,verify:true)}
                    if let model=state.modelFor(job),model.problem==nil {
                        Button("Run model",systemImage:"play.fill"){state.selected=model;state.page = .inference}.help("Review settings in Inference before starting")
                    }else if job.target.ssh != nil {Button("View in Models"){state.page = .models}}
                }else{
                    if job.status != .cancelled {
                        Button(job.status == .paused && job.pausable ? "Resume":"Retry"){manager.retry(job.id,state:state)}
                        Button("Cancel"){manager.cancel(job.id)}
                    }
                    if job.target.tele,let new=state.tele?.mounts.first,new.path != job.target.path{
                        Button("Review remount…"){showRetarget=true}
                    }
                }
                Button("Destination",systemImage:"folder"){openTarget()}
                Spacer()
                Badge(state.health(job.target) ? "Connected":"Unavailable",state.health(job.target) ? .aqua:.orange)
                Button(logs ? "Hide logs":"View logs"){logs.toggle()}
            }.controlSize(.small)
            if let stage=job.stage{Hint("Staged on "+stage.name+" • "+size(Double(job.stageBytes)))}
            if job.target.tele {Hint("TDrive local staging, all tasks • "+size(state.tele?.stagingBytes))}
            if logs {
                Divider()
                Hint(job.target.path)
                Text(job.logs.joined(separator:"\n")).font(.caption.monospaced()).textSelection(.enabled)
            }
        }.alert("Confirm the new TDrive destination",isPresented:$showRetarget){
            Button("Use new mount"){
                if let new=state.tele?.mounts.first,let i=manager.jobs.firstIndex(where:{$0.id==job.id}) {
                    manager.jobs[i].target=Place("TDrive",folder:new,tele:true)
                    manager.jobs[i].log("New TDrive destination approved")
                    manager.save()
                }
            }
            Button("Cancel",role:.cancel){}
        }message:{Text("Previous folder\n"+job.target.path+"\n\nNew folder\n"+(state.tele?.mounts.first?.path ?? "Unavailable")+"\n\nReview before retrying.")}
    }
    @ViewState var showRetarget=false
    func openTarget(){
        if let id=job.target.ssh {
            if let w=state.prefs.workers.first(where:{$0.id==id}){state.indexSSH(w);state.page = .models}
            return
        }
        guard state.health(job.target) else{state.notice="Destination unavailable. Reconnect it before browsing.";return}
        if job.source == .ollama,let root=try? OllamaStore.root(for:job.target){NSWorkspace.shared.open(root)}
        else{NSWorkspace.shared.open(job.target.url)}
    }
}

struct DownloadForm:View{
    @Bindable var state:Workspace
    @Environment(\.dismiss) var dismiss
    @ViewState var source=ModelSource.hub
    @ViewState var query=""
    @ViewState var token=""
    @ViewState var useKey=false
    @ViewState var message=""
    @ViewState var variants=[Variant]()
    @ViewState var selectedID=""
    @ViewState var target:Place?
    @ViewState var staging:Place?
    @ViewState var finding=false
    @ViewState var confirm=false
    @ViewState var searchTask:Task<Void,Never>?
    @ViewState var selectionFilter=""
    @ViewState var lookupID=UUID()
    var selected:Variant?{variants.first{$0.id==selectedID}}
    var hint:String{
        switch source {
        case .hub:"owner/repository or huggingface.co file URL"
        case .ollama:"Model name and tag, e.g. gemma3:1b"
        case .direct:"https://example.org/model.gguf"
        }
    }
    var compatible:[Variant]{variants.filter{fit($0)=="May fit"}}
    func fit(_ v:Variant)->String{
        Estimate(weights:Double(v.bytes),context:state.prefs.plan.context,kvBytes:nil,available:state.memoryBudget,staging:0,disk:nil).verdict
    }
    var recommended:String?{compatible.last?.id}
    var body:some View{
        VStack(alignment:.leading,spacing:16){
            HStack{
                Text("Download Model").font(.title2.bold())
                Spacer()
                Badge(size(state.memoryBudget,precision:2)+" available",.bridge)
            }
            Picker("Source",selection:$source){ForEach(ModelSource.allCases,id:\.self){Text($0.rawValue)}}.labelsHidden().pickerStyle(.segmented)
            HStack{
                TextField(hint,text:$query).textFieldStyle(.roundedBorder).onSubmit{find()}
                Button("Find models",systemImage:"magnifyingglass"){find()}.disabled(finding || query.isEmpty)
            }
            if source == .hub {
                DisclosureGroup("Private or gated repository"){
                    HStack{
                        Toggle("Use Keychain",isOn:$useKey)
                        SecureField("Read token",text:$token)
                        Button("Save"){do{try TokenVault.save(token);useKey=true;token="";message="Read token saved in Keychain."}catch{message=error.localizedDescription}}.disabled(token.isEmpty)
                        Button("Forget"){do{try TokenVault.forget();useKey=false;message="Token removed."}catch{message=error.localizedDescription}}
                    }.padding(.top,6)
                }
            }
            if finding{HStack{ProgressView().controlSize(.small);Hint("Fetching metadata…")}}
            if !message.isEmpty{Hint(message)}
            if !variants.isEmpty {
                choices
            }else{
                Hint("Look up the published files and sizes before choosing where to store them. No weights download during lookup.")
            }
            Divider()
            destination
            HStack{
                Button("Cancel"){dismiss()}.keyboardShortcut(.cancelAction)
                Spacer()
                if let selected{Text(size(Double(selected.bytes))+"  ·  \(selected.files.count) files").foregroundStyle(.secondary)}
                Button("Review download…"){confirm=true}.buttonStyle(.borderedProminent).disabled(target==nil || selected==nil || finding)
            }
        }.padding(24).frame(width:710)
        .onChange(of:source){_,_ in reset();query="";staging=nil}
        .onChange(of:query){_,_ in reset()}
        .onChange(of:useKey){_,_ in reset()}
        .onDisappear{searchTask?.cancel()}
        .task{state.transfers.managedRoot=try? await OllamaStore.activeRoot()}
        .alert("Start this download?",isPresented:$confirm){
            Button("Start download"){
                guard let selected,let target else{return}
                let job=DownloadRecord(source:source,variant:selected,target:target,stage:staging,authenticated:useKey)
                state.page = .downloads;state.transfers.add(job,state:state);dismiss()
            }
            Button("Cancel",role:.cancel){}
        }message:{Text(review)}
    }
    var review:String{
        guard let selected,let target else{return ""}
        var text=selected.title+"\n"+size(Double(selected.bytes),precision:2)+" to "+target.name+"\n"+target.path
        if let staging{text+="\nFirst stage on "+staging.name+" at "+staging.path+". The staged copy is retained."}
        if target.tele{text+="\nWebDAV can cache the entire file locally and require a second write."}
        if source == .ollama {text+="\n"+storeInfo}
        return text
    }
    var storeInfo:String{
        guard let target,let root=try? OllamaStore.root(for:target) else{return "Choose an accessible mounted model store."}
        let mode=state.transfers.managedRoot?.standardizedFileURL.path==root.standardizedFileURL.path ? "Current Ollama server":"Isolated Ollama server. The default ollama list only sees this store when its server uses this path."
        return mode+" • "+(root.path as NSString).abbreviatingWithTildeInPath
    }
    var choices:some View{
        VStack(spacing:7){
            HStack{
                Text("Variants").fontWeight(.semibold)
                Spacer()
                if variants.count>6 {TextField("Filter files",text:$selectionFilter).frame(width:180)}
                Text("Context \(state.prefs.plan.context)").font(.caption).foregroundStyle(.secondary)
            }
            ScrollView{
                LazyVStack(spacing:4){
                    ForEach(variants.filter{selectionFilter.isEmpty || $0.title.localizedCaseInsensitiveContains(selectionFilter)}) { v in
                        Button{selectedID=v.id}label:{
                            HStack {
                                Image(systemName:selectedID==v.id ? "checkmark.circle.fill":"circle").foregroundStyle(selectedID==v.id ? Color.bridge:Color.secondary)
                                VStack(alignment:.leading,spacing:2){Text(v.quant).fontWeight(.semibold);Text(v.title).font(.caption).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)}
                                Spacer()
                                Text(size(Double(v.bytes),precision:2)).monospacedDigit()
                                Badge(recommended==v.id ? "Recommended":fit(v),fit(v)=="May fit" ? .aqua:.orange)
                            }.padding(8).background(selectedID==v.id ? Color.bridge.opacity(0.1):Color.muted,in:RoundedRectangle(cornerRadius:9)).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }.frame(height:min(165,CGFloat(variants.count)*56))
            Hint("Estimates include a 256 KiB/token cache allowance and runtime reserve. Recommendation picks the largest estimated fit. Check actual allocation before inference.")
        }
    }
    var destination:some View{
        VStack(alignment:.leading,spacing:9){
            HStack {
                Text("Destination").fontWeight(.medium)
                Spacer()
                Menu(target?.name ?? "Choose storage…"){
                    ForEach(state.targets){p in
                        Button(p.name+" • "+(state.health(p) ? size(state.available(p))+" free":"Unavailable")){target=p;staging=nil}.disabled(!state.health(p) || (source == .ollama && p.ssh != nil))
                    }
                    if state.tele?.mounts.isEmpty != false{Text("TDrive • disconnected")}
                    Button("Choose folder…"){if let p=pick(){target=p;staging=nil}}
                }.frame(width:300)
            }
            if let target{
                Hint((target.path as NSString).abbreviatingWithTildeInPath+"  ·  "+size(state.available(target))+" free")
                if source == .ollama{Hint(storeInfo)}
                else if target.ssh==nil{
                    HStack{
                        Text("Staging").foregroundStyle(.secondary)
                        Spacer()
                        Menu(staging?.name ?? "Write to destination"){
                            Button("Write to destination"){staging=nil}
                            ForEach(state.targets.filter{$0.id != target.id && !$0.tele && $0.path != home.appending(path:"models").path}){p in Button(p.name){staging=p}}
                            Button("Choose staging folder…"){if let p=pick(){staging=p}}
                        }.frame(width:300)
                    }
                }
                if target.tele || Volume(url:target.url).remote && target.ssh==nil{
                    let required=Double(selected?.bytes ?? 0)+256*MiB
                    Text("WebDAV may need "+size(required)+" locally. Mac free "+size(state.sample.diskFree)+". Staging elsewhere does not remove the final cache requirement.").font(.callout).foregroundStyle(.orange).fixedSize(horizontal:false,vertical:true)
                }
            }
        }
    }
    func pick()->Place?{
        let p=NSOpenPanel();p.canChooseDirectories=true;p.canChooseFiles=false;p.prompt="Select folder"
        guard p.runModal() == .OK,let url=p.url else{return nil}
        return Place(url.lastPathComponent,folder:url)
    }
    func reset(){
        searchTask?.cancel();lookupID=UUID();variants=[];selectedID="";message="";selectionFilter="";finding=false
    }
    func find(){
        reset()
        let token=lookupID
        finding=true
        searchTask=Task{
            defer{if lookupID==token{finding=false}}
            do{
                let list=try await ModelLookup().fetch(query,source:source,privateAccess:useKey)
                guard token==lookupID else{return}
                variants=list
                selectedID=recommended ?? list.first?.id ?? ""
            }catch{if token==lookupID{message=(error as? Failure)?.message ?? "Could not retrieve metadata. Check the source and network connection."}}
        }
    }
}
