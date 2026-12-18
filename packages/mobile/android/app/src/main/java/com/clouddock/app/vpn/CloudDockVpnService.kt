package com.clouddock.app.vpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.app.NotificationCompat
import com.clouddock.app.MainActivity
import com.clouddock.app.R
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * CloudDock VpnService — runs the user-space TCP stack that turns OS-captured
 * IP/TCP packets into per-stream "proxy" events for the JS layer.
 *
 * The JS layer forwards each stream over WebRTC to a remote ProxyServer
 * (typically on the NAS). Inbound bytes from the remote are written back
 * through [writeProxyPacket], which the service frames into a minimal IP+TCP
 * response packet and writes to the TUN.
 *
 * Scope / non-goals (deliberate simplifications):
 *   - IPv4 only
 *   - TCP only (UDP / ICMP packets are silently dropped — DNS is therefore
 *     expected to be resolved by the system before reaching the tunnel)
 *   - No retransmission / congestion control. Each TCP stream is identified
 *     by the 4-tuple; sequence numbers are tracked so that we can emit the
 *     right acknowledgement window, but lost packets are not recovered.
 */
class CloudDockVpnService : VpnService() {

    companion object {
        const val TAG = "CloudDockVpn"
        const val NOTIFICATION_CHANNEL_ID = "clouddock_vpn"
        const val NOTIFICATION_ID = 1001

        const val EVENT_PROXY_CONNECT = "vpnProxyConnect"
        const val EVENT_PROXY_DATA = "vpnProxyData"
        const val EVENT_PROXY_CLOSE = "vpnProxyClose"
        const val EVENT_STATUS = "vpnStatusChanged"

        @Volatile
        var eventSink: ((String, Any?) -> Unit)? = null

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var instance: CloudDockVpnService? = null
    }

    private var vpnInterface: ParcelFileDescriptor? = null
    private var inputStream: FileInputStream? = null
    private var outputStream: FileOutputStream? = null
    private var executor: ExecutorService? = null
    private var lastIntent: Intent? = null
    private var vpnMtu: Int = 1280
    private val writeLock = Any()

    private val streams = ConcurrentHashMap<String, TcpStream>()
    private val streamKeyIndex = ConcurrentHashMap<String, String>()

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == "STOP") {
            stopVpn()
            return START_NOT_STICKY
        }

        startForeground(NOTIFICATION_ID, buildNotification("正在启动异地组网..."))

        lastIntent = intent

        val tunnelAddress = intent?.getStringExtra("tunnelAddress") ?: "100.64.0.2"
        val subnetMask = intent?.getStringExtra("subnetMask") ?: "255.255.255.0"
        val mtu = intent?.getIntExtra("mtu", 1280) ?: 1280
        val routes = intent?.getStringArrayListExtra("routes") ?: arrayListOf("100.64.0.0/24")
        val dnsServers = intent?.getStringArrayListExtra("dnsServers") ?: arrayListOf()

        startVpn(tunnelAddress, subnetMask, mtu, routes, dnsServers)
        return START_STICKY
    }

    override fun onBind(intent: Intent?): android.os.IBinder? {
        return null
    }

    private fun startVpn(
        address: String,
        mask: String,
        mtu: Int,
        routes: ArrayList<String>,
        dnsServers: ArrayList<String>
    ) {
        if (isRunning) return

        val builder = Builder()
            .setSession("CloudDock VPN")
            .addAddress(address, prefixLength(mask))
            .setMtu(mtu)
            .setBlocking(true)

        // The user-space stack only handles TCP. Exclude this app's own
        // traffic (WebRTC media/ICE, signaling WebSocket, API calls) from the
        // tunnel so the P2P transport cannot be captured and dropped by TUN.
        try {
            builder.addDisallowedApplication(packageName)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to exclude CloudDock from VPN: ${e.message}")
        }

        for (route in routes) {
            val parts = route.split("/")
            if (parts.size == 2) {
                builder.addRoute(parts[0], parts[1].toInt())
            }
        }

        // Only install DNS servers when explicitly requested. The TUN stack
        // drops UDP, so hijacking DNS into the tunnel would break name
        // resolution for everything on the device.
        for (dns in dnsServers) {
            if (dns.isNotBlank()) {
                builder.addDnsServer(dns)
            }
        }

        vpnMtu = mtu
        vpnInterface = builder.establish()
        if (vpnInterface == null) {
            Log.e(TAG, "Failed to establish VPN interface")
            val manager = getSystemService(NotificationManager::class.java)
            manager?.notify(NOTIFICATION_ID, buildNotification("VPN 启动失败"))
            return
        }

        inputStream = FileInputStream(vpnInterface!!.fileDescriptor)
        outputStream = FileOutputStream(vpnInterface!!.fileDescriptor)
        isRunning = true
        instance = this

        val manager = getSystemService(NotificationManager::class.java)
        manager?.notify(NOTIFICATION_ID, buildNotification("异地组网连接中"))
        emitEvent(EVENT_STATUS, mapOf("status" to "connected"))

        executor = Executors.newSingleThreadExecutor()
        executor?.execute { readLoop() }
    }

    private fun emitEvent(eventName: String, payload: Any?) {
        try {
            eventSink?.invoke(eventName, payload)
        } catch (e: Exception) {
            Log.w(TAG, "eventSink failed for $eventName", e)
        }
    }

    private fun readLoop() {
        val buffer = ByteArray(32767)
        var consecutiveErrors = 0
        while (isRunning) {
            try {
                val length = inputStream?.read(buffer) ?: break
                if (length > 0) {
                    handleInboundPacket(buffer, length)
                }
                consecutiveErrors = 0
            } catch (e: Exception) {
                if (!isRunning) break
                consecutiveErrors++
                // 跳过坏包继续处理，不让单个异常杀死整个 TUN 读循环
                Log.e(TAG, "readLoop: error #$consecutiveErrors processing packet, skipping", e)
                if (consecutiveErrors >= 50) {
                    Log.e(TAG, "readLoop: too many consecutive errors ($consecutiveErrors), exiting loop")
                    break
                }
            }
        }
    }

    private fun handleInboundPacket(buf: ByteArray, length: Int) {
        try {
            if (length < IPV4_HEADER_MIN) return
            val version = (buf[0].toInt() ushr 4) and 0x0F
            if (version != 4) return

            val ihl = (buf[0].toInt() and 0x0F) * 4
            if (ihl < IPV4_HEADER_MIN || length < ihl) return

            val protocol = buf[9].toInt() and 0xFF
            val srcIp = ipToInt(buf, 12)
            val dstIp = ipToInt(buf, 16)
            val totalLen = ((buf[2].toInt() and 0xFF) shl 8) or (buf[3].toInt() and 0xFF)

            if (protocol == IP_PROTO_TCP) {
                if (length < ihl + TCP_HEADER_MIN) return
                handleTcpPacket(buf, length, ihl, srcIp, dstIp, totalLen)
            } else {
                // UDP/ICMP/etc — not supported in proxy mode
            }
        } catch (e: Exception) {
            Log.e(TAG, "handleInboundPacket: dropped malformed packet", e)
        }
    }

    private fun handleTcpPacket(
        buf: ByteArray,
        length: Int,
        ipHeaderLen: Int,
        srcIp: Int,
        dstIp: Int,
        ipTotalLen: Int
    ) {
        try {
            handleTcpPacketInner(buf, length, ipHeaderLen, srcIp, dstIp, ipTotalLen)
        } catch (e: Exception) {
            Log.e(TAG, "handleTcpPacket: dropped malformed TCP packet", e)
        }
    }

    private fun handleTcpPacketInner(
        buf: ByteArray,
        length: Int,
        ipHeaderLen: Int,
        srcIp: Int,
        dstIp: Int,
        ipTotalLen: Int
    ) {
        val tcpOffset = ipHeaderLen
        val srcPort = ((buf[tcpOffset].toInt() and 0xFF) shl 8) or (buf[tcpOffset + 1].toInt() and 0xFF)
        val dstPort = ((buf[tcpOffset + 2].toInt() and 0xFF) shl 8) or (buf[tcpOffset + 3].toInt() and 0xFF)
        val dataOffset = ((buf[tcpOffset + 12].toInt() ushr 4) and 0x0F) * 4
        val flags = buf[tcpOffset + 13].toInt() and 0xFF
        val seqNum = readUint32(buf, tcpOffset + 4)
        val ackNum = readUint32(buf, tcpOffset + 8)
        val window = ((buf[tcpOffset + 14].toInt() and 0xFF) shl 8) or (buf[tcpOffset + 15].toInt() and 0xFF)

        val payloadStart = ipHeaderLen + dataOffset
        val payloadEnd = minOf(length, ipTotalLen)
        val payloadLen = (payloadEnd - payloadStart).coerceAtLeast(0)

        val key = streamKey(srcIp, srcPort, dstIp, dstPort)
        val isFin = (flags and TCP_FIN) != 0
        val isRst = (flags and TCP_RST) != 0
        val isSyn = (flags and TCP_SYN) != 0
        val isAck = (flags and TCP_ACK) != 0

        // SYN-only: register the stream in CONNECTING state and ask the JS
        // layer to connect to the NAS. The local SYN+ACK is deliberately NOT
        // sent here: it is only sent after the NAS confirms the remote TCP
        // connection via proxy_connected. Otherwise the local app believes
        // the connection succeeded even when the NAS target is unreachable.
        if (isSyn && !isAck) {
            val existingId = streamKeyIndex[key]
            if (existingId != null) {
                val existing = streams[existingId]
                if (existing == null) {
                    streamKeyIndex.remove(key)
                } else {
                    if (existing.state == StreamState.CONNECTED) {
                        // Retransmitted SYN for an established stream.
                        sendSynAck(existing)
                    }
                    // While CONNECTING, ignore duplicate SYNs (wait for NAS).
                    return
                }
            }

            val streamId = "stream_${System.currentTimeMillis().toString(36)}_${(0..0xffff).random().toString(16)}"
            val isn = (System.nanoTime() and 0xFFFFFFFFL).toInt()
            val stream = TcpStream(
                streamId = streamId,
                srcIp = srcIp,
                srcPort = srcPort,
                dstIp = dstIp,
                dstPort = dstPort,
                localIsn = isn,
                localSeq = isn,
                remoteSeq = (seqNum + 1) and 0xFFFFFFFFL.toInt(),
                remoteWindow = window,
                state = StreamState.CONNECTING
            )
            streams[streamId] = stream
            streamKeyIndex[key] = streamId

            emitEvent(EVENT_PROXY_CONNECT, mapOf(
                "streamId" to streamId,
                "host" to intToIp(dstIp),
                "port" to dstPort
            ))
            return
        }

        val streamId = streamKeyIndex[key]
        if (streamId == null) {
            return
        }
        val stream = streams[streamId] ?: return

        if (isRst) {
            closeStream(streamId, sendFinAck = false)
            return
        }

        if (stream.state != StreamState.CONNECTED) {
            // No SYN+ACK has been sent yet, so a well-behaved client cannot
            // send payload. Drop anything unexpected until confirmed, but a
            // FIN while still connecting means the app gave up: cancel the
            // pending NAS connect instead of leaking the stream.
            if (isFin) {
                closeStream(streamId, sendFinAck = false)
            }
            return
        }

        if (payloadLen > 0) {
            val payload = ByteArray(payloadLen)
            System.arraycopy(buf, payloadStart, payload, 0, payloadLen)
            stream.remoteSeq = (stream.remoteSeq + payloadLen) and 0xFFFFFFFFL.toInt()
            stream.remoteWindow = window
            // sendAck 先于 eventSink：保证 ACK 一定回到客户端
            sendAck(stream)
            emitEvent(EVENT_PROXY_DATA, mapOf(
                "streamId" to streamId,
                "data" to android.util.Base64.encodeToString(payload, android.util.Base64.NO_WRAP)
            ))
        }

        if (isFin) {
            stream.remoteSeq = (stream.remoteSeq + 1) and 0xFFFFFFFFL.toInt()
            closeStream(streamId, sendFinAck = true)
        }
    }

    /**
     * JS → native: called when the NAS confirmed the target TCP connection.
     * Completes the local handshake by sending SYN+ACK with the proper
     * sequence numbers (SYN consumes one sequence number).
     */
    fun confirmProxyStream(streamId: String) {
        val stream = streams[streamId] ?: return
        if (stream.state == StreamState.CONNECTED) return
        stream.state = StreamState.CONNECTED
        stream.localSeq = (stream.localIsn + 1) and 0xFFFFFFFFL.toInt()
        sendSynAck(stream)
    }

    /**
     * JS → native: called when the NAS failed to connect to the target.
     * Rejects the local connection with RST instead of leaving it hanging.
     */
    fun resetProxyStream(streamId: String) {
        val stream = streams.remove(streamId) ?: return
        streamKeyIndex.remove(streamKey(stream.srcIp, stream.srcPort, stream.dstIp, stream.dstPort))
        val seq = if (stream.state == StreamState.CONNECTED) stream.localSeq else stream.localIsn
        writeTun(buildTcpPacket(
            srcIp = stream.dstIp,
            srcPort = stream.dstPort,
            dstIp = stream.srcIp,
            dstPort = stream.srcPort,
            seq = seq,
            ack = stream.remoteSeq,
            flags = TCP_RST or TCP_ACK,
            window = 0,
            payload = null
        ))
    }

    private fun sendSynAck(stream: TcpStream) {
        writeTun(buildTcpPacket(
            srcIp = stream.dstIp,
            srcPort = stream.dstPort,
            dstIp = stream.srcIp,
            dstPort = stream.srcPort,
            seq = stream.localIsn,
            ack = stream.remoteSeq,
            flags = TCP_SYN or TCP_ACK,
            window = 65535,
            payload = null
        ))
    }

    private fun sendAck(stream: TcpStream) {
        writeTun(buildTcpPacket(
            srcIp = stream.dstIp,
            srcPort = stream.dstPort,
            dstIp = stream.srcIp,
            dstPort = stream.srcPort,
            seq = stream.localSeq,
            ack = stream.remoteSeq,
            flags = TCP_ACK,
            window = 65535,
            payload = null
        ))
    }

    private fun sendFinAck(stream: TcpStream) {
        writeTun(buildTcpPacket(
            srcIp = stream.dstIp,
            srcPort = stream.dstPort,
            dstIp = stream.srcIp,
            dstPort = stream.srcPort,
            seq = stream.localSeq,
            ack = stream.remoteSeq,
            flags = TCP_FIN or TCP_ACK,
            window = 65535,
            payload = null
        ))
    }

    private fun closeStream(streamId: String, sendFinAck: Boolean) {
        val stream = streams.remove(streamId) ?: return
        streamKeyIndex.remove(streamKey(stream.srcIp, stream.srcPort, stream.dstIp, stream.dstPort))
        if (sendFinAck) {
            sendFinAck(stream)
        }
        eventSink?.invoke(EVENT_PROXY_CLOSE, mapOf("streamId" to streamId))
    }

    /**
     * JS → native: write a payload (received from the remote ProxyServer) into
     * the local TCP stream. The packet is wrapped in a minimal IP+TCP header
     * and injected into the TUN. Sequence numbers are advanced.
     */
    fun writeProxyPacket(streamId: String, data: ByteArray) {
        val stream = streams[streamId] ?: return
        if (stream.state != StreamState.CONNECTED) return
        if (data.isEmpty()) return

        // Segment the payload so each injected IP packet stays within MTU.
        // A single TCP segment larger than (MTU - IP/TCP headers) is rejected
        // or fragmented unpredictably by the device network stack.
        val maxPayload = (vpnMtu - IPV4_HEADER_MIN - TCP_HEADER_MIN).coerceAtLeast(256)
        var offset = 0
        while (offset < data.size) {
            val end = minOf(offset + maxPayload, data.size)
            val chunk = if (offset == 0 && end == data.size) data else data.copyOfRange(offset, end)
            val pkt = buildTcpPacket(
                srcIp = stream.dstIp,
                srcPort = stream.dstPort,
                dstIp = stream.srcIp,
                dstPort = stream.srcPort,
                seq = stream.localSeq,
                ack = stream.remoteSeq,
                flags = TCP_PSH or TCP_ACK,
                window = 65535,
                payload = chunk
            )
            stream.localSeq = (stream.localSeq + chunk.size) and 0xFFFFFFFFL.toInt()
            writeTun(pkt)
            offset = end
        }
    }

    /** JS → native: half-close a stream (FIN). */
    fun closeProxyStream(streamId: String) {
        val stream = streams.remove(streamId) ?: return
        streamKeyIndex.remove(streamKey(stream.srcIp, stream.srcPort, stream.dstIp, stream.dstPort))
        if (stream.state == StreamState.CONNECTED) {
            val pkt = buildTcpPacket(
                srcIp = stream.dstIp,
                srcPort = stream.dstPort,
                dstIp = stream.srcIp,
                dstPort = stream.srcPort,
                seq = stream.localSeq,
                ack = stream.remoteSeq,
                flags = TCP_FIN or TCP_ACK,
                window = 65535,
                payload = null
            )
            stream.localSeq = (stream.localSeq + 1) and 0xFFFFFFFFL.toInt()
            writeTun(pkt)
        }
    }

    private fun writeTun(packet: ByteArray) {
        try {
            synchronized(writeLock) {
                outputStream?.write(packet)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error writing to TUN", e)
        }
    }

    private fun buildTcpPacket(
        srcIp: Int,
        srcPort: Int,
        dstIp: Int,
        dstPort: Int,
        seq: Int,
        ack: Int,
        flags: Int,
        window: Int,
        payload: ByteArray?
    ): ByteArray {
        val tcpHeaderLen = TCP_HEADER_MIN
        val payloadLen = payload?.size ?: 0
        val totalLen = IPV4_HEADER_MIN + tcpHeaderLen + payloadLen

        val pkt = ByteArray(totalLen)

        // IPv4 header (IHL = 5, no options) — 20 bytes at offset 0
        pkt[0] = ((4 shl 4) or 5).toByte()            // version + IHL
        pkt[1] = 0                                     // DSCP/ECN
        pkt[2] = ((totalLen ushr 8) and 0xFF).toByte() // total length hi
        pkt[3] = (totalLen and 0xFF).toByte()          // total length lo
        // pkt[4..5] identification = 0
        // pkt[6..7] flags/fragment offset
        pkt[6] = 0x40                                  // Don't Fragment
        pkt[7] = 0                                     // fragment offset
        pkt[8] = 64.toByte()                           // TTL
        pkt[9] = IP_PROTO_TCP.toByte()                 // protocol
        // pkt[10..11] header checksum (filled below)
        // IPv4 source address is at offset 12..15, destination at 16..19.
        pkt[12] = ((srcIp ushr 24) and 0xFF).toByte()
        pkt[13] = ((srcIp ushr 16) and 0xFF).toByte()
        pkt[14] = ((srcIp ushr 8) and 0xFF).toByte()
        pkt[15] = (srcIp and 0xFF).toByte()
        pkt[16] = ((dstIp ushr 24) and 0xFF).toByte()
        pkt[17] = ((dstIp ushr 16) and 0xFF).toByte()
        pkt[18] = ((dstIp ushr 8) and 0xFF).toByte()
        pkt[19] = (dstIp and 0xFF).toByte()

        // TCP header — 20 bytes at offset 20
        val tcpOffset = IPV4_HEADER_MIN
        pkt[tcpOffset] = ((srcPort ushr 8) and 0xFF).toByte()
        pkt[tcpOffset + 1] = (srcPort and 0xFF).toByte()
        pkt[tcpOffset + 2] = ((dstPort ushr 8) and 0xFF).toByte()
        pkt[tcpOffset + 3] = (dstPort and 0xFF).toByte()
        // pkt[tcpOffset + 4..7] sequence number
        pkt[tcpOffset + 4] = ((seq ushr 24) and 0xFF).toByte()
        pkt[tcpOffset + 5] = ((seq ushr 16) and 0xFF).toByte()
        pkt[tcpOffset + 6] = ((seq ushr 8) and 0xFF).toByte()
        pkt[tcpOffset + 7] = (seq and 0xFF).toByte()
        // pkt[tcpOffset + 8..11] acknowledgement number
        pkt[tcpOffset + 8] = ((ack ushr 24) and 0xFF).toByte()
        pkt[tcpOffset + 9] = ((ack ushr 16) and 0xFF).toByte()
        pkt[tcpOffset + 10] = ((ack ushr 8) and 0xFF).toByte()
        pkt[tcpOffset + 11] = (ack and 0xFF).toByte()
        pkt[tcpOffset + 12] = (((tcpHeaderLen / 4) shl 4)).toByte()  // data offset
        pkt[tcpOffset + 13] = flags.toByte()                          // flags
        pkt[tcpOffset + 14] = ((window ushr 8) and 0xFF).toByte()     // window hi
        pkt[tcpOffset + 15] = (window and 0xFF).toByte()              // window lo
        // pkt[tcpOffset + 16..17] checksum = 0 (filled below)
        // pkt[tcpOffset + 18..19] urgent pointer = 0

        // Copy payload after TCP header
        if (payloadLen > 0 && payload != null) {
            System.arraycopy(payload, 0, pkt, tcpOffset + tcpHeaderLen, payloadLen)
        }

        // Fill TCP checksum
        val tcpChecksum = tcpChecksum(pkt, tcpOffset, tcpHeaderLen + payloadLen, srcIp, dstIp)
        pkt[tcpOffset + 16] = (tcpChecksum ushr 8).toByte()
        pkt[tcpOffset + 17] = (tcpChecksum and 0xFF).toByte()

        // Fill IP header checksum. The IP header checksum covers bytes 0..19,
        // which includes the addresses; it is computed after they are written.
        val ipChecksum = ipChecksum(pkt, IPV4_HEADER_MIN)
        pkt[10] = (ipChecksum ushr 8).toByte()
        pkt[11] = (ipChecksum and 0xFF).toByte()

        return pkt
    }

    private fun ipChecksum(buf: ByteArray, len: Int): Int {
        var sum = 0L
        var i = 0
        while (i + 1 < len) {
            sum += ((buf[i].toInt() and 0xFF) shl 8) or (buf[i + 1].toInt() and 0xFF)
            i += 2
        }
        if (i < len) {
            sum += (buf[i].toInt() and 0xFF) shl 8
        }
        while (sum shr 16 != 0L) {
            sum = (sum and 0xFFFF) + (sum shr 16)
        }
        return (sum.inv() and 0xFFFF).toInt()
    }

    private fun tcpChecksum(
        buf: ByteArray,
        tcpOffset: Int,
        tcpLen: Int,
        srcIp: Int,
        dstIp: Int
    ): Int {
        var sum = 0L
        sum += (srcIp ushr 16) and 0xFFFF
        sum += srcIp and 0xFFFF
        sum += (dstIp ushr 16) and 0xFFFF
        sum += dstIp and 0xFFFF
        sum += IP_PROTO_TCP.toLong()
        sum += tcpLen.toLong()
        var i = tcpOffset
        val end = tcpOffset + tcpLen
        while (i + 1 < end) {
            sum += ((buf[i].toInt() and 0xFF) shl 8) or (buf[i + 1].toInt() and 0xFF)
            i += 2
        }
        if (i < end) {
            sum += (buf[i].toInt() and 0xFF) shl 8
        }
        while (sum shr 16 != 0L) {
            sum = (sum and 0xFFFF) + (sum shr 16)
        }
        return (sum.inv() and 0xFFFF).toInt()
    }

    private fun streamKey(srcIp: Int, srcPort: Int, dstIp: Int, dstPort: Int): String {
        return "$srcIp:$srcPort->$dstIp:$dstPort"
    }

    private fun ipToInt(buf: ByteArray, offset: Int): Int {
        return ((buf[offset].toInt() and 0xFF) shl 24) or
            ((buf[offset + 1].toInt() and 0xFF) shl 16) or
            ((buf[offset + 2].toInt() and 0xFF) shl 8) or
            (buf[offset + 3].toInt() and 0xFF)
    }

    @Suppress("unused")
    private fun ipToInt(addr: String): Int {
        return try {
            val bytes = InetAddress.getByName(addr) as Inet4Address
            ByteBuffer.wrap(bytes.address).int
        } catch (e: Exception) {
            0
        }
    }

    private fun intToIp(value: Int): String {
        return "${(value ushr 24) and 0xFF}.${(value ushr 16) and 0xFF}.${(value ushr 8) and 0xFF}.${value and 0xFF}"
    }

    private fun readUint32(buf: ByteArray, offset: Int): Int {
        return ((buf[offset].toInt() and 0xFF) shl 24) or
            ((buf[offset + 1].toInt() and 0xFF) shl 16) or
            ((buf[offset + 2].toInt() and 0xFF) shl 8) or
            (buf[offset + 3].toInt() and 0xFF)
    }

    fun addRoutes(newRoutes: ArrayList<String>): Boolean {
        if (!isRunning || vpnInterface == null) {
            Log.w(TAG, "Cannot add routes: VPN not running")
            return false
        }

        val currentAddress = lastIntent?.getStringExtra("tunnelAddress") ?: "100.64.0.2"
        val currentMask = lastIntent?.getStringExtra("subnetMask") ?: "255.255.255.0"
        val currentMtu = lastIntent?.getIntExtra("mtu", 1280) ?: 1280
        val currentDns = lastIntent?.getStringArrayListExtra("dnsServers") ?: arrayListOf()
        val currentRoutes = lastIntent?.getStringArrayListExtra("routes") ?: arrayListOf("100.64.0.0/24")

        // A VpnService.Builder route table is immutable after establish(): the
        // only way to add a route is to rebuild the interface, which drops every
        // active TCP stream and restarts the read loop. The routes passed at
        // startup already cover the common private LAN ranges, so skip the
        // rebuild when every requested route is already contained in an
        // existing route.
        val missingRoutes = ArrayList<String>()
        for (route in newRoutes) {
            if (!isRouteCovered(route, currentRoutes)) {
                missingRoutes.add(route)
            }
        }
        if (missingRoutes.isEmpty()) {
            Log.i(TAG, "addRoutes: all routes already covered, keeping VPN alive: $newRoutes")
            return true
        }

        val mergedRoutes = ArrayList(currentRoutes)
        mergedRoutes.addAll(missingRoutes)
        lastIntent?.putStringArrayListExtra("routes", mergedRoutes)

        Log.i(TAG, "addRoutes: rebuilding VPN for new routes $missingRoutes")
        stopVpnInternal()
        startVpn(currentAddress, currentMask, currentMtu, mergedRoutes, currentDns)
        return true
    }

    /** True when `route` (a.b.c.d/prefix) is fully inside any route in `existing`. */
    private fun isRouteCovered(route: String, existing: List<String>): Boolean {
        val (net, prefix) = parseCidr(route) ?: return false
        for (candidate in existing) {
            val (candNet, candPrefix) = parseCidr(candidate) ?: continue
            if (candPrefix <= prefix) {
                val mask = if (candPrefix == 0) 0 else (-1 shl (32 - candPrefix))
                if ((net and mask) == (candNet and mask)) return true
            }
        }
        return false
    }

    private fun parseCidr(cidr: String): Pair<Int, Int>? {
        val parts = cidr.split("/")
        if (parts.size != 2) return null
        val prefix = parts[1].toIntOrNull() ?: return null
        if (prefix < 0 || prefix > 32) return null
        val ip = ipToInt(parts[0])
        if (ip == 0 && parts[0] != "0.0.0.0") return null
        return Pair(ip, prefix)
    }

    private fun stopVpnInternal() {
        isRunning = false
        instance = null
        try {
            inputStream?.close()
            outputStream?.close()
            vpnInterface?.close()
        } catch (e: Exception) {
            Log.e(TAG, "Error closing VPN", e)
        }
        inputStream = null
        outputStream = null
        vpnInterface = null
        executor?.shutdownNow()
        executor = null
        streams.clear()
        streamKeyIndex.clear()
        emitEvent(EVENT_STATUS, mapOf("status" to "disconnected"))
    }

    private fun stopVpn() {
        stopVpnInternal()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        stopVpn()
        super.onDestroy()
    }

    private fun prefixLength(mask: String): Int {
        val parts = mask.split(".")
        var count = 0
        for (part in parts) {
            val num = part.toInt()
            count += Integer.bitCount(num)
        }
        return count
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "CloudDock VPN",
                NotificationManager.IMPORTANCE_LOW
            )
            val manager = getSystemService(NotificationManager::class.java)
            manager?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(contentText: String = "异地组网连接中"): Notification {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this, 0, intent, PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setContentTitle("CloudDock VPN")
            .setContentText(contentText)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .build()
    }

    private enum class StreamState { CONNECTING, CONNECTED }

    private data class TcpStream(
        val streamId: String,
        val srcIp: Int,
        val srcPort: Int,
        val dstIp: Int,
        val dstPort: Int,
        val localIsn: Int,
        var localSeq: Int,
        var remoteSeq: Int,
        var remoteWindow: Int,
        var state: StreamState
    )
}

private const val IPV4_HEADER_MIN = 20
private const val TCP_HEADER_MIN = 20
private const val IP_PROTO_TCP = 6
private const val TCP_FIN = 0x01
private const val TCP_SYN = 0x02
private const val TCP_RST = 0x04
private const val TCP_PSH = 0x08
private const val TCP_ACK = 0x10
