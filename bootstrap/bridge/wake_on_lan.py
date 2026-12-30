# -- turning on a server on the same local network ------------------------------------------
#
# A server that is off can only be reached by its network card, with a "magic packet" sent by
# another machine on the same local network. Rented cloud servers do not support this.
SIOCGIFADDR = 0x8915
SIOCETHTOOL = 0x8946
ETHTOOL_GWOL = 5
ETHTOOL_SWOL = 6
WAKE_MAGIC = 1 << 5
LOCAL_NETWORKS = tuple(
    ipaddress.IPv4Network(network) for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)


def _wol_ioctl(device: str, command: int, wol_options: int = 0) -> tuple[int, int]:
    """Asks (ETHTOOL_GWOL) or sets (ETHTOOL_SWOL) how a card may wake: (supported, enabled)."""
    if fcntl is None:
        raise OSError("Not available on this system.")
    # struct ethtool_wolinfo: cmd, supported, wolopts, sopass[6]
    info = ctypes.create_string_buffer(struct.pack("=III6x", command, 0, wol_options), 20)
    request = struct.pack("16sP16x", device.encode("ascii"), ctypes.addressof(info))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock.fileno(), SIOCETHTOOL, request)
    _, supported, enabled = struct.unpack_from("=III", info.raw)
    return supported, enabled


def _default_route_device() -> str | None:
    with open("/proc/net/route", encoding="ascii") as fh:
        rows = [line.split() for line in fh.readlines()[1:]]
    routes = [(int(r[6]), r[0]) for r in rows if len(r) > 7 and r[1] == r[7] == "00000000"]
    return min(routes)[1] if routes else None


def wake_card() -> dict[str, str] | None:
    """This server's own network card, when another machine could wake the server through it."""
    try:
        device = _default_route_device()
        if not device or not _wol_ioctl(device, ETHTOOL_GWOL)[0] & WAKE_MAGIC:
            return None
        with open(f"/sys/class/net/{device}/address", encoding="ascii") as fh:
            mac = fh.read(32).strip().lower()
        request = struct.pack("16s240x", device.encode("ascii"))
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            answer = fcntl.ioctl(sock.fileno(), SIOCGIFADDR, request)
        ip = socket.inet_ntoa(answer[20:24])
        _validate_wake_target({"mac": mac, "ip": ip})
    except (OSError, ValueError, BridgeRequestError):
        return None
    return {"mac": mac, "ip": ip}


def allow_wake_up() -> None:
    """Best effort, before a shutdown: many cards ignore magic packets until told otherwise."""
    try:
        device = _default_route_device()
        if not device:
            return
        supported, enabled = _wol_ioctl(device, ETHTOOL_GWOL)
        if supported & WAKE_MAGIC and not enabled & WAKE_MAGIC:
            _wol_ioctl(device, ETHTOOL_SWOL, enabled | WAKE_MAGIC)
    except (OSError, ValueError):
        pass


def _validate_wake_target(payload: dict[str, Any]) -> tuple[str, str]:
    mac, ip = payload.get("mac"), payload.get("ip")
    if payload.keys() != {"mac", "ip"} or not isinstance(mac, str) or not isinstance(ip, str):
        raise BridgeRequestError(400, "Fields 'mac' and 'ip' are required.")
    # An odd first byte means a group of cards, never one server.
    if not re.fullmatch(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}", mac) or int(mac[:2], 16) & 1:
        raise BridgeRequestError(400, "Field 'mac' is invalid.")
    try:
        address = ipaddress.IPv4Address(ip)
    except ValueError:
        raise BridgeRequestError(400, "Field 'ip' is invalid.") from None
    if not any(address in network for network in LOCAL_NETWORKS):
        raise BridgeRequestError(400, "Field 'ip' must be on a local network.")
    return mac, ip


def _is_neighbour(mac: str, ip: str) -> bool:
    with open("/proc/net/arp", encoding="ascii") as fh:
        rows = [line.split() for line in fh.readlines()[1:]]
    return any(len(r) > 3 and r[0] == ip and r[3].lower() == mac for r in rows)


def wake_target_nearby(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Whether a server that is on now shares a local network with this one. Only then does the
    system know its card's address first-hand, so a wrong claim by that server changes nothing.
    """
    mac, ip = _validate_wake_target(payload)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.sendto(b"\0", (ip, 9))  # makes the system look up the card's address
        for _ in range(10):
            if _is_neighbour(mac, ip):
                return {"nearby": True}
            time.sleep(0.1)
    except OSError:
        pass
    return {"nearby": False}


def send_wake_signal(payload: dict[str, Any]) -> dict[str, Any]:
    mac, ip = _validate_wake_target(payload)
    packet = b"\xff" * 6 + bytes.fromhex(mac.replace(":", "")) * 16
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect((ip, 9))  # sends nothing, only picks the network card to use
            source = route.getsockname()[0]
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.bind((source, 0))
            for _ in range(3):
                sock.sendto(packet, ("255.255.255.255", 9))
    except OSError:
        raise BridgeRequestError(503, "Could not send the wake-up signal.") from None
    return {"sent": True}


