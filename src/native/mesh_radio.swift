// CoreBluetooth carries frames. Tin owns the protocol node and the bounded inboxes, so an unsolicited file
// never reaches the filesystem. Only the serial radio queue touches the transport or the link set.
import CBluetoothMessaging
import Foundation

private final class Radio: LinkHost {
    let localID: PeerID
    let node: OpaquePointer
    let queue = DispatchQueue(label: "tin.mesh.bluetooth")
    let transport = CoreBluetoothTransport()
    var links = Set<Int>()
    var known = [Int: PeerID]()
    var timer: DispatchSourceTimer?

    init(_ node: OpaquePointer, _ id: PeerID) {
        self.node = node
        localID = id
    }
    func start() {
        queue.async {
            self.transport.start(host: self, queue: self.queue)
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.setEventHandler { [weak self] in self?.drive() }
            timer.schedule(deadline: .now(), repeating: .milliseconds(25), leeway: .milliseconds(3))
            timer.resume()
            self.timer = timer
        }
    }
    func stop() {
        queue.sync {
            timer?.cancel()
            timer = nil
            transport.stop()
            for l in links { linkDown(l) }
        }
    }
    func drive() {
        guard timer != nil else { return }
        let close = tin_bt_tick()
        for l in links {
            if close & (1 << l) != 0 { transport.close(link: l); continue }
            if known[l] == nil {
                var id = btm_id()
                if locked({ btm_link_peer(node, Int32(l), &id) }) == 0 {
                    let peer = PeerID(id)
                    known[l] = peer
                    transport.identified(link: l, as: peer)
                }
            }
            if isWaiting(l) { transport.flush(link: l) }
        }
    }
    func locked<T>(_ f: () -> T) -> T {
        tin_bt_lock()
        defer { tin_bt_unlock() }
        return f()
    }
    func linkUp(initiator: Bool, mtu: Int) -> Int? {
        guard let l = (0..<12).first(where: { !links.contains($0) }),
              locked({ btm_link_up(node, Int32(l), initiator ? 1 : 0, Int32(mtu)) }) == 0 else { return nil }
        links.insert(l)
        return l
    }
    func linkDown(_ link: Int) {
        guard links.remove(link) != nil else { return }
        known[link] = nil
        locked { btm_link_down(node, Int32(link)) }
    }
    func received(_ frame: Data, on link: Int) {
        guard links.contains(link) else { return }
        frame.withUnsafeBytes { bytes in
            locked { btm_link_rx(node, Int32(link), bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count) }
        }
        drive()
    }
    func nextFrame(for link: Int) -> Data? {
        var buf = [UInt8](repeating: 0, count: Int(BTM_FRAME_MAX))
        let n = locked { btm_link_next(node, Int32(link), &buf) }
        return n == 0 ? nil : Data(buf.prefix(n))
    }
    func isWaiting(_ link: Int) -> Bool { locked { btm_link_pending(node, Int32(link)) != 0 } }
    func isLinked(to peer: PeerID) -> Bool { known.values.contains(peer) }
    func isLinked(toPrefix p: String) -> Bool { known.values.contains { $0.hex.hasPrefix(p) } }
    func bluetooth(_ state: BluetoothState) {
        switch state {
        case .starting: tin_bt_state(0)
        case .on: tin_bt_state(1)
        case .off: tin_bt_state(-1)
        case .unauthorized: tin_bt_state(-2)
        case .unsupported: tin_bt_state(-3)
        }
    }
    func signal(_ rssi: Int, on link: Int) {}
}

// An explicit Keychain service gives the program a persistent identity. Otherwise each process gets a fresh one.
@_cdecl("tin_radio_seed")
public func seed(_ out: UnsafeMutablePointer<UInt8>) -> Int32 {
    if let scouting = getenv("TIN_MESH_SCOUTING"), String(cString: scouting) == "off" { return -1 }
    do {
        let id: Identity
        if let key = getenv("TIN_MESH_BLUETOOTH_KEYCHAIN"), key.pointee != 0 {
            id = try Identity.keychain(service: "tin.mesh." + String(cString: key))
        } else { id = Identity() }
        id.seed.copyBytes(to: out, count: 32)
        return 0
    } catch { return -2 }
}

@_cdecl("tin_radio_start")
public func start(_ node: OpaquePointer, _ id: UnsafePointer<CChar>) -> UnsafeMutableRawPointer {
    let radio = Radio(node, PeerID(String(cString: id))!)
    radio.start()
    return Unmanaged.passRetained(radio).toOpaque()
}

@_cdecl("tin_radio_stop")
public func stop(_ handle: UnsafeMutableRawPointer) {
    Unmanaged<Radio>.fromOpaque(handle).takeRetainedValue().stop()
}
