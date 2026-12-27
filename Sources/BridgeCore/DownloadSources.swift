import Foundation
import Security

public enum ModelSource:String,Codable,CaseIterable,Sendable {
    case hub="Hugging Face", ollama="Ollama", direct="Direct URL"
}
public struct Asset:Codable,Hashable,Sendable {
    public var name:String, url:URL, bytes:Int64, sha:String?, etag:String?
    public var resumable:Bool {sha != nil || etag != nil}
    public init(name:String,url:URL,bytes:Int64,sha:String?=nil,etag:String?=nil)throws{
        guard Self.validName(name),bytes>0,bytes<10_000_000_000_000,
              sha==nil || sha!.wholeMatch(of:#/[a-f0-9]{64}/#) != nil else{throw Failure("Invalid file name, size or SHA-256.")}
        self.name=name;self.url=url;self.bytes=bytes;self.sha=sha
        self.etag=etag.flatMap{$0.hasPrefix("\"") && $0.hasSuffix("\"") ? $0:nil}
    }
    public static func validName(_ name:String)->Bool{
        !name.isEmpty && name.utf8.count<=200 && !name.hasPrefix(".") && !name.hasPrefix("-") &&
        name.rangeOfCharacter(from:CharacterSet.controlCharacters.union(CharacterSet(charactersIn:"/:\\\0")))==nil
    }
}
public struct Variant:Codable,Identifiable,Sendable {
    public var title:String,files:[Asset]
    public var id:String {files.first?.url.absoluteString ?? title}
    public var bytes:Int64 {files.reduce(0){$0+$1.bytes}}
    public var quant:String {
        title.uppercased().firstMatch(of:#/(?:I?Q[1-8](?:_[A-Z0-9]+)*|BF16|F16|F32)/#).map{String($0.0)} ?? (title.lowercased().hasSuffix("gguf") ? "GGUF":"Unknown")
    }
    public init(title:String,files:[Asset]){self.title=title;self.files=files}
}
public enum TokenVault {
    static var query:[String:Any] { [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:"com.vamsi061.ResourceBridge.huggingface",kSecAttrAccount as String:"read-token"] }
    public static func save(_ value:String)throws{
        let token=value.trimmingCharacters(in:.whitespacesAndNewlines)
        guard token.wholeMatch(of:#/hf_[a-zA-Z0-9_-]+/#) != nil else {throw Failure("Enter a Hugging Face read token.")}
        let changes=[kSecValueData as String:Data(token.utf8),kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly] as [String:Any]
        var status=SecItemUpdate(query as CFDictionary,changes as CFDictionary)
        if status==errSecItemNotFound{status=SecItemAdd(query.merging(changes){$1} as CFDictionary,nil)}
        guard status==errSecSuccess else {throw Failure("Keychain could not save this token.")}
    }
    public static func forget()throws{
        let status=SecItemDelete(query as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {throw Failure("Could not remove the saved token.")}
    }
    static func read()throws->String{
        var request=query
        request[kSecReturnData as String]=true
        var result:CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary,&result)==errSecSuccess,let data=result as? Data,let value=String(data:data,encoding:.utf8) else{throw Failure("Save a read token in Keychain or turn off private access.")}
        return value
    }
}
class WebPolicy:NSObject,URLSessionTaskDelegate,@unchecked Sendable {
    static var config:URLSessionConfiguration {
        let c=URLSessionConfiguration.ephemeral
        c.urlCache=nil;c.httpCookieStorage=nil;c.urlCredentialStorage=nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.timeoutIntervalForRequest=60;c.timeoutIntervalForResource=86400
        return c
    }
    static func request(_ url:URL,authenticated:Bool=false)throws->URLRequest{
        guard url.scheme=="https",url.user==nil,url.password==nil,url.host != nil else{throw Failure("Use a secure HTTPS URL without embedded credentials.")}
        var r=URLRequest(url:url)
        r.setValue("identity",forHTTPHeaderField:"Accept-Encoding")
        if authenticated {
            guard url.host=="huggingface.co",url.port==nil else{throw Failure("Token use is limited to Hugging Face.")}
            r.setValue("Bearer "+(try TokenVault.read()),forHTTPHeaderField:"Authorization")
        }
        return r
    }
    func urlSession(_ session:URLSession,task:URLSessionTask,willPerformHTTPRedirection response:HTTPURLResponse,newRequest request:URLRequest,completionHandler:@escaping(URLRequest?)->Void){
        guard let url=request.url,url.scheme=="https",url.user==nil,url.password==nil else{completionHandler(nil);return}
        var next=request
        if url.host != "huggingface.co" || url.port != nil {next.setValue(nil,forHTTPHeaderField:"Authorization")}
        for key in ["Range","If-Range","If-Match","Accept-Encoding"] {
            next.setValue(task.originalRequest?.value(forHTTPHeaderField:key),forHTTPHeaderField:key)
        }
        completionHandler(next)
    }
    static let web=URLSession(configuration:config,delegate:WebPolicy(),delegateQueue:nil)
    static func check(_ response:URLResponse)throws->HTTPURLResponse {
        guard let h=response as? HTTPURLResponse else{throw Failure("No HTTP response.")}
        switch h.statusCode {
        case 200,206:return h
        case 401,403:throw Failure("Access denied. Check repository access and your read token.")
        case 404:throw Failure("Model, revision or file not found.")
        default:throw Failure("Server returned HTTP \(h.statusCode).")
        }
    }
}
public struct HubReference {
    public let repo:String, revision:String?,file:String?
    public init(_ input:String)throws{
        let raw=input.trimmingCharacters(in:.whitespacesAndNewlines)
        let parts:[String]
        if raw.contains("://"){
            guard let url=URL(string:raw),url.scheme=="https",url.host=="huggingface.co",url.user==nil,url.password==nil else{throw Failure("Use a huggingface.co repository or file URL.")}
            parts=url.pathComponents.filter{$0 != "/"}
        }else{parts=raw.components(separatedBy:"/")}
        guard parts.count>=2,parts.prefix(2).allSatisfy({$0.wholeMatch(of:#/[A-Za-z0-9_][A-Za-z0-9_.-]*/#) != nil}) else{throw Failure("Enter owner/repository or a Hugging Face URL.")}
        repo=parts.prefix(2).joined(separator:"/")
        if parts.count>2 {
            guard parts.count>=4,["blob","resolve","tree"].contains(parts[2]),parts[3].wholeMatch(of:#/[a-zA-Z0-9_.-]+/#) != nil,parts[3] != ".." else{throw Failure("Unsupported repository link. Use a model or direct file URL.")}
            revision=parts[3];file=parts[2]=="tree" ? nil:parts.dropFirst(4).joined(separator:"/")
        }else{revision=nil;file=nil}
    }
}
public struct ModelLookup {
    public init(){}
    struct Listing:Decodable{
        struct Entry:Decodable{
            struct LFS:Decodable{let sha256:String?}
            let rfilename:String,size:Int64?,lfs:LFS?
        }
        let sha:String,siblings:[Entry]
    }
    public static func parseHub(_ data:Data,reference:HubReference)throws->[Variant]{
        let list=try JSONDecoder().decode(Listing.self,from:data)
        guard list.sha.wholeMatch(of:#/[a-f0-9]{40,64}/#) != nil,list.siblings.count<=60000 else{throw Failure("Unusable repository revision or listing.")}
        let root=URL(string:"https://huggingface.co/\(reference.repo)/resolve/\(list.sha)")!
        var groups=[String:[(Int,Int,String,Asset)]]()
        for entry in list.siblings {
            let path=entry.rfilename,lower=path.lowercased()
            guard lower.hasSuffix(".gguf") || lower.hasSuffix(".safetensors"), let n=entry.size,n>0,
            path.split(separator:"/",omittingEmptySubsequences:false).allSatisfy({Asset.validName(String($0))}) else{continue}
            let name=(path as NSString).lastPathComponent
            if (name.lowercased().contains("mmproj") || name.lowercased().hasPrefix("mtp-")) && reference.file != path {continue}
            let asset=try Asset(name:name,url:root.appending(path:path),bytes:n,sha:entry.lfs?.sha256)
            var key=path,idx=1,count=1
            if let split=path.firstMatch(of:#/-(\d{5})-of-(\d{5})(\.(?:gguf|safetensors))$/#) {
                idx=Int(split.1) ?? 0;count=Int(split.2) ?? 0
                key=String(path[..<split.range.lowerBound])+String(split.3)
            }
            groups[key,default:[]].append((idx,count,path,asset))
        }
        let variants=groups.compactMap { key, group -> Variant? in
            guard !group.isEmpty,group.count<=512,reference.file==nil || group.contains(where:{$0.2==reference.file}) else{return nil}
            let sorted=group.sorted{$0.0<$1.0}
            guard sorted.enumerated().allSatisfy({$0.element.0==$0.offset+1 && $0.element.1==group.count}) else{return nil}
            return Variant(title:key,files:sorted.map{$0.3})
        }
        guard !variants.isEmpty else{throw Failure("No complete GGUF or safetensors variants with known sizes were found.")}
        return variants.sorted{$0.bytes<$1.bytes}
    }
    public func fetch(_ input:String,source:ModelSource,privateAccess:Bool=false) async throws->[Variant] {
        switch source {
        case .hub:
            let ref=try HubReference(input)
            let rev=ref.revision.map{"/revision/"+$0} ?? ""
            let url=URL(string:"https://huggingface.co/api/models/"+ref.repo+rev+"?blobs=true")!
            let (data,res)=try await WebPolicy.web.data(for:WebPolicy.request(url,authenticated:privateAccess))
            _=try WebPolicy.check(res)
            return try Self.parseHub(data,reference:ref)
        case .direct:
            guard let url=URL(string:input),url.query==nil,url.fragment==nil,["gguf","safetensors"].contains(url.pathExtension.lowercased()) else{throw Failure("Use a stable HTTPS model URL ending in .gguf or .safetensors without a secret query string.")}
            var r=try WebPolicy.request(url);r.httpMethod="HEAD"
            let (_,res)=try await WebPolicy.web.data(for:r)
            let h=try WebPolicy.check(res)
            let name=url.lastPathComponent
            let digest=h.value(forHTTPHeaderField:"X-Checksum-Sha256")?.lowercased()
            let file=try Asset(name:name,url:url,bytes:h.expectedContentLength,sha:digest,etag:h.value(forHTTPHeaderField:"ETag"))
            return [Variant(title:name,files:[file])]
        case .ollama:return [try await OllamaStore.manifest(input)]
        }
    }
}
