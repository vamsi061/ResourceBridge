import Darwin
import Foundation
import Metal

public struct Sample: Identifiable {
    public let id = Date()
    public let installed = Double(ProcessInfo.processInfo.physicalMemory)
    public let available: Double?
    public let diskFree: Double?
    public let diskTotal: Double?
    public let metalName: String?
    public let workingSet: Double?
    public var used: Double? { available.map { max(0, installed - $0) } }
    public init() {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: stats) / 4)
        let host = mach_host_self()
        defer { mach_port_deallocate(mach_task_self_, host) }
        let ok = withUnsafeMutablePointer(to: &stats) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                host_statistics64(host, HOST_VM_INFO64, $0, &count)
            }
        }
        available =
            ok == KERN_SUCCESS
            ? min(
                installed, (Double(stats.free_count) + Double(stats.inactive_count)) * Double(vm_kernel_page_size))
            : nil
        let attrs = try? FileManager.default.attributesOfFileSystem(forPath: home.path)
        diskFree = (attrs?[.systemFreeSize] as? NSNumber)?.doubleValue
        diskTotal = (attrs?[.systemSize] as? NSNumber)?.doubleValue
        let device = MTLCreateSystemDefaultDevice()
        metalName = device?.name
        workingSet = device.map { Double($0.recommendedMaxWorkingSetSize) }
    }
}

extension Sample {
    public static func residentBytes(pid:Int32)->Double? {
        var info=proc_taskinfo()
        let count=Int32(MemoryLayout<proc_taskinfo>.size)
        guard proc_pidinfo(pid,PROC_PIDTASKINFO,0,&info,count)==count else{return nil}
        return Double(info.pti_resident_size)
    }
}
