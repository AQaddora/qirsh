#!/usr/bin/env python3
"""Independent cross-check of the TRON derivation vectors in test/wallet-kit.test.ts.

Uses only the Python standard library (hashlib, hmac) plus the from-scratch secp256k1 and Keccak-256 below,
so it shares no code with the JavaScript libraries the wallet kit bundles.

    python3 scripts/verify-tron-vector.py

BIP39 seed (PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic") -> BIP32 m/44'/195'/0'/0/0 -> secp256k1
-> keccak256(X || Y)[12:] -> 0x41 prefix -> base58check.
"""
import hashlib
import hmac
import sys

# ---- Keccak-256 (original Keccak padding 0x01, as Ethereum and TRON use; not NIST SHA3-256) ----
RC = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000, 0x000000000000808B,
    0x0000000080000001, 0x8000000080008081, 0x8000000000008009, 0x000000000000008A, 0x0000000000000088,
    0x0000000080008009, 0x000000008000000A, 0x000000008000808B, 0x800000000000008B, 0x8000000000008089,
    0x8000000000008003, 0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
]
ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
M64 = (1 << 64) - 1


def rol(v, n):
    return ((v << n) | (v >> (64 - n))) & M64 if n else v


def keccak_f(a):
    for rc in RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ rol(c[(x + 1) % 5], 1) for x in range(5)]
        a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = rol(a[x][y], ROT[x][y])
        a = [[b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
        a[0][0] ^= rc
    return a


def keccak256(data: bytes) -> bytes:
    rate = 136
    msg = bytearray(data) + b"\x01"
    while len(msg) % rate:
        msg.append(0)
    msg[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(msg), rate):
        block = msg[off : off + rate]
        for i in range(rate // 8):
            x, y = i % 5, i // 5
            a[x][y] ^= int.from_bytes(block[8 * i : 8 * i + 8], "little")
        a = keccak_f(a)
    out = b""
    for i in range(4):
        out += a[i % 5][i // 5].to_bytes(8, "little")
    return out


# ---- secp256k1 ----
P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)


def add(p, q):
    if p is None:
        return q
    if q is None:
        return p
    if p[0] == q[0] and (p[1] + q[1]) % P == 0:
        return None
    if p == q:
        lam = 3 * p[0] * p[0] * pow(2 * p[1], -1, P) % P
    else:
        lam = (q[1] - p[1]) * pow(q[0] - p[0], -1, P) % P
    x = (lam * lam - p[0] - q[0]) % P
    return (x, (lam * (p[0] - x) - p[1]) % P)


def mul(k, p=G):
    r = None
    while k:
        if k & 1:
            r = add(r, p)
        p = add(p, p)
        k >>= 1
    return r


def compressed(pt):
    return bytes([2 + (pt[1] & 1)]) + pt[0].to_bytes(32, "big")


# ---- BIP39 + BIP32 ----
def seed(mnemonic: str, passphrase: str = "") -> bytes:
    return hashlib.pbkdf2_hmac("sha512", mnemonic.encode(), ("mnemonic" + passphrase).encode(), 2048)


def derive(seed_bytes: bytes, path: str) -> bytes:
    i = hmac.new(b"Bitcoin seed", seed_bytes, hashlib.sha512).digest()
    k, chain = int.from_bytes(i[:32], "big"), i[32:]
    for part in path.split("/")[1:]:
        hardened = part.endswith("'")
        idx = int(part.rstrip("'")) + (0x80000000 if hardened else 0)
        data = (b"\x00" + k.to_bytes(32, "big") if hardened else compressed(mul(k))) + idx.to_bytes(4, "big")
        i = hmac.new(chain, data, hashlib.sha512).digest()
        k, chain = (int.from_bytes(i[:32], "big") + k) % N, i[32:]
    return k.to_bytes(32, "big")


# ---- TRON address ----
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def base58check(payload: bytes) -> str:
    full = payload + hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    n, out = int.from_bytes(full, "big"), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(full) - len(full.lstrip(b"\x00"))) + out


def tron_address(priv: bytes) -> str:
    pt = mul(int.from_bytes(priv, "big"))
    pub = pt[0].to_bytes(32, "big") + pt[1].to_bytes(32, "big")
    return base58check(b"\x41" + keccak256(pub)[12:])


def main():
    # Keccak sanity: published Keccak-256 test values.
    assert keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    assert keccak256(b"abc").hex() == "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
    # BIP39 sanity: the official Trezor vector (passphrase "TREZOR") for the all-"abandon" phrase.
    abandon = "abandon " * 11 + "about"
    assert seed(abandon, "TREZOR").hex().startswith("c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e5349553")
    # BIP32 sanity: the well-known Ethereum address of the same phrase at m/44'/60'/0'/0/0.
    eth = keccak256(b"".join(c.to_bytes(32, "big") for c in mul(int.from_bytes(derive(seed(abandon), "m/44'/60'/0'/0/0"), "big"))))[12:]
    assert eth.hex() == "9858effd232b4033e47d90003d41ec34ecaeda94", eth.hex()
    # TRON address of private key 1 (the fee payer in test/helpers.ts).
    assert tron_address((1).to_bytes(32, "big")) == "TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC"

    for phrase in [abandon, "legal winner thank year wave sausage worth useful legal winner thank yellow"]:
        key = derive(seed(phrase), "m/44'/195'/0'/0/0")
        print(f"{phrase}\n  private key {key.hex()}\n  address     {tron_address(key)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
