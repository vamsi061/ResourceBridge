import Foundation

public struct Worker: Codable, Identifiable, Equatable {
    public var id = UUID()
    public var name = "", host = "", user = "", key = ""
    public var port = 22, rpcPort = 50052
    public var enabled = true, retry = false, windows = false
    public init() {}
    public func validate() throws {
        guard host.range(of: #"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}\z"#, options: .regularExpression) != nil,
            user.range(of: #"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\z"#, options: .regularExpression) != nil,
            (1...65535).contains(port), (1...65535).contains(rpcPort),
            key.isEmpty || (key.hasPrefix("/") && !key.contains("%") && !key.contains("\n"))
        else {
            throw Failure("Enter a valid host, user, ports and an absolute key file path if needed.")
        }
    }
    public static func parse(_ command: String) throws -> Worker {
        let bad = Failure(
            "Use ssh [-p port] [-i key] user@host. Shell syntax, extra flags and remote commands are refused.")
        guard command.range(of: #"^[ a-zA-Z0-9./:_@~\-]+\z"#, options: .regularExpression) != nil else {
            throw bad
        }
        var pieces = command.split(separator: " ").map(String.init)
        guard pieces.first == "ssh", pieces.count >= 2 else { throw bad }
        pieces.removeFirst()
        var worker = Worker()
        while pieces.count > 1 {
            let flag = pieces.removeFirst()
            let value = pieces.removeFirst()
            if flag == "-p", let port = Int(value) {
                worker.port = port
            } else if flag == "-i" {
                worker.key = (value as NSString).expandingTildeInPath
            } else {
                throw bad
            }
        }
        guard let dest = pieces.first else { throw bad }
        let parts = dest.components(separatedBy: "@")
        guard parts.count == 2 else { throw bad }
        worker.user = parts[0]
        worker.host = parts[1]
        worker.name = worker.host
        try worker.validate()
        return worker
    }
    public enum Action {
        case probe
        case forward(Int, start: Bool)
        case files
    }
    public func job(_ action: Action) throws -> Job {
        try validate()
        var args = [
            "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o",
            "UpdateHostKeys=no", "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10", "-o",
            "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2", "-o", "ExitOnForwardFailure=yes", "-p",
            String(port),
        ]
        if !key.isEmpty { args += ["-o", "IdentitiesOnly=yes", "-i", key] }
        var remote: String?
        switch action {
        case .probe: remote = windows ? Self.windowsProbe : Self.probe
        case .files:
            remote =
                windows
                ? #"powershell -NoProfile -NonInteractive -Command "Get-ChildItem -Path $HOME\models -File -Filter *.gguf -Recurse | Select-Object -First 500 | ForEach-Object {Write-Output ($_.Length.ToString() + ' ' + $_.FullName)}""#
                : #"find "$HOME/models" "$HOME/llama.cpp/models" -maxdepth 5 -type f -iname '*.gguf' -printf '%s %p\n' 2>/dev/null | head -500"#
        case .forward(let local, let start):
            guard (1024...65535).contains(local) else { throw Failure("Invalid forwarding port.") }
            args += ["-L", "127.0.0.1:\(local):127.0.0.1:\(rpcPort)"]
            if start {
                args[2] = "-tt"
                guard !windows else {
                    throw Failure("Start the Windows RPC process separately, then choose Tunnel.")
                }
                remote =
                    #"for b in ggml-rpc-server rpc-server "$HOME/llama.cpp/build/bin/ggml-rpc-server" "$HOME/llama.cpp/build/bin/rpc-server"; do if command -v "$b" >/dev/null 2>&1; then exec "$b" --host 127.0.0.1 --port "#
                    + String(rpcPort) + #"; fi; done; echo 'rpc-server not found' >&2; exit 127"#
            } else {
                args += ["-N"]
            }
        }
        args.append(user + "@" + host)
        if let remote { args.append(remote) }
        return Job("/usr/bin/ssh", args)
    }
    // A fixed script, no host-supplied or user-entered shell fragments.
    static let probe = #"""
        set -e
        echo os=$(uname -sm)
        echo id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || cat /etc/machine-id)
        echo cpu=$(nproc)
        awk '/MemTotal:/{print "total="$2*1024.0} /MemAvailable:/{print "free="$2*1024.0}' /proc/meminfo
        echo uptime=$(cut -d. -f1 /proc/uptime)
        df -Pk "$HOME" | tail -1 | awk '{print "disk="$2*1024.0;print "space="$4*1024.0}'
        echo fs=$(stat -f -c %T "$HOME" 2>/dev/null)
        if test -w "$HOME"; then echo write=yes; fi
        echo gpu=$(if command -v nvidia-smi >/dev/null; then nvidia-smi --query-gpu=name --format=csv,noheader | head -4; else ls /dev/dri/render* 2>/dev/null; fi)
        report_limit() {
          d="$1"; root="$2"
          case "$d" in *..*) d="$root";; esac
          while true; do
            if test -r "$d/$3" && test -r "$d/$4"; then echo limit=$(cat "$d/$3"),$(cat "$d/$4"); fi
            if test "$d" = "$root" || test "$d" = "$root/" || test "$d" = /; then break; fi
            d=$(dirname "$d")
          done
        }
        cg=$(awk -F: '$1=="0"{print $3}' /proc/self/cgroup)
        report_limit "/sys/fs/cgroup$cg" /sys/fs/cgroup memory.max memory.current
        cg=$(awk -F: '$2~/(^|,)memory(,|$)/{print $3}' /proc/self/cgroup)
        report_limit "/sys/fs/cgroup/memory$cg" /sys/fs/cgroup/memory memory.limit_in_bytes memory.usage_in_bytes
        """#
    static let windowsProbe =
        #"powershell -NoProfile -NonInteractive -Command "$o=Get-CimInstance Win32_OperatingSystem; $d=Get-PSDrive ($HOME.Substring(0,1)); echo ('os='+$o.Caption+' '+$o.OSArchitecture);echo ('id='+(Get-CimInstance Win32_ComputerSystemProduct).UUID);echo ('cpu='+$env:NUMBER_OF_PROCESSORS);echo ('total='+($o.TotalVisibleMemorySize*1024));echo ('free='+($o.FreePhysicalMemory*1024));echo ('disk='+($d.Used+$d.Free));echo ('space='+$d.Free);echo ('uptime='+[int]((Get-Date)-$o.LastBootUpTime).TotalSeconds);echo ('gpu='+((Get-CimInstance Win32_VideoController).Name -join ', '))""#
}
public struct HostInfo {
    public let id: String, os: String, cpu: String, gpu: String, fs: String
    public let total: Double, free: Double, disk: Double?, space: Double?, uptime: Double?, ms: Int, writable: Bool
    public let date = Date()
    public init(_ raw: String, ms: Int) throws {
        var fields = [String: String]()
        var limits = [(Double, Double)]()
        for line in raw.split(whereSeparator: \.isNewline) {
            let pair = line.components(separatedBy: "=")
            guard pair.count == 2 else { continue }
            if pair[0] == "limit" {
                let n = pair[1].split(separator: ",").compactMap { Double($0) }
                if n.count == 2, n[0] >= 0, n[1] >= 0 { limits.append((n[0], n[1])) }
            } else {
                fields[pair[0]] = pair[1]
            }
        }
        guard let t = Double(fields["total"] ?? ""), let f = Double(fields["free"] ?? ""), t.isFinite, t > 0,
            f.isFinite, f >= 0,
            let identity = fields["id"], !identity.isEmpty
        else { throw Failure("Missing machine identity or memory counters. This host cannot be counted safely.") }
        id = identity
        os = fields["os"] ?? "Unknown"
        cpu = fields["cpu"] ?? "Unknown"
        gpu = fields["gpu"] ?? ""
        fs = fields["fs"] ?? "Unknown"
        writable = fields["write"] == "yes"
        total = min(t, limits.map { $0.0 }.min() ?? t)
        free = max(0, min(total, f, limits.map { $0.0 - $0.1 }.min() ?? f))
        disk = Double(fields["disk"] ?? "")
        space = Double(fields["space"] ?? "")
        uptime = Double(fields["uptime"] ?? "")
        self.ms = ms
    }
}
public struct SSHService {
    public let runner: any CommandRunner
    public init(runner: any CommandRunner = SystemRunner()) { self.runner = runner }
    public func inspect(_ worker: Worker) async throws -> HostInfo {
        let start = Date()
        let raw = try await runner.run(worker.job(.probe), timeout: 23)
        return try HostInfo(raw, ms: Int(Date().timeIntervalSince(start) * 1000))
    }
}
