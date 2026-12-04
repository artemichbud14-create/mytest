#!/usr/bin/env python3
"""Generate LiteChat icons (Web, Windows .ico, Android mipmaps) and a PKCS12 signing keystore."""
import base64
import datetime
import math
import os
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def make_icon(size: int, maskable: bool = False) -> Image.Image:
    S = size * 4  # supersample
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # Gradient background
    c1 = (99, 102, 241)   # indigo-500
    c2 = (139, 92, 246)   # violet-500
    c3 = (56, 189, 248)   # sky-400
    grad = Image.new("RGBA", (S, S))
    gp = grad.load()
    for y in range(S):
        for x in range(0, S, 4):
            t = (x / S * 0.55 + y / S * 0.45)
            col = lerp(c1, c2, min(1.0, t * 1.4)) if t < 0.7 else lerp(c2, c3, (t - 0.7) / 0.3)
            for dx in range(4):
                if x + dx < S:
                    gp[x + dx, y] = (*col, 255)

    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    pad = int(S * (0.04 if maskable else 0.0))
    radius = int(S * 0.24)
    if maskable:
        md.rectangle([0, 0, S, S], fill=255)
    else:
        md.rounded_rectangle([pad, pad, S - pad, S - pad], radius=radius, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    scale = 0.78 if maskable else 1.0
    cx, cy = S / 2, S / 2

    # Chat bubble
    bw = S * 0.58 * scale
    bh = S * 0.44 * scale
    left = cx - bw / 2
    top = cy - bh / 2 - S * 0.02 * scale
    right = cx + bw / 2
    bottom = cy + bh / 2 - S * 0.02 * scale
    br = int(S * 0.13 * scale)
    d.rounded_rectangle([left, top, right, bottom], radius=br, fill=(255, 255, 255, 255))
    # Tail
    tx = left + bw * 0.24
    d.polygon([
        (tx, bottom - 2),
        (tx + bw * 0.18, bottom - 2),
        (tx - bw * 0.04, bottom + S * 0.09 * scale),
    ], fill=(255, 255, 255, 255))

    # Three dots inside bubble (typing / chat)
    dot_r = S * 0.042 * scale
    mid_y = (top + bottom) / 2
    for i, dx in enumerate((-0.15, 0.0, 0.15)):
        px = cx + bw * dx
        col = (99, 102, 241, 255) if i != 2 else (56, 189, 248, 255)
        d.ellipse([px - dot_r, mid_y - dot_r, px + dot_r, mid_y + dot_r], fill=col)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def generate_icons():
    web_assets = ROOT / "web" / "assets"
    web_assets.mkdir(parents=True, exist_ok=True)
    make_icon(192).save(web_assets / "icon-192.png")
    make_icon(512).save(web_assets / "icon-512.png")
    make_icon(512, maskable=True).save(web_assets / "maskable-512.png")
    make_icon(64).save(web_assets / "favicon.png")

    # Windows .ico
    win_res = ROOT / "windows" / "Resources"
    win_res.mkdir(parents=True, exist_ok=True)
    ico_img = make_icon(256)
    ico_img.save(
        win_res / "app.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )

    # Android mipmaps
    densities = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    for name, px in densities.items():
        mdir = ROOT / "android" / "app" / "src" / "main" / "res" / f"mipmap-{name}"
        mdir.mkdir(parents=True, exist_ok=True)
        make_icon(px).save(mdir / "ic_launcher.png")
        make_icon(px).save(mdir / "ic_launcher_round.png")
        fg_px = int(px * 108 / 48)
        # Adaptive foreground: transparent background, bubble only
        S = fg_px * 4
        fg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        d = ImageDraw.Draw(fg)
        cx, cy = S / 2, S / 2
        bw, bh = S * 0.40, S * 0.30
        left, top = cx - bw / 2, cy - bh / 2 - S * 0.015
        right, bottom = cx + bw / 2, cy + bh / 2 - S * 0.015
        d.rounded_rectangle([left, top, right, bottom], radius=int(S * 0.09), fill=(255, 255, 255, 255))
        tx = left + bw * 0.24
        d.polygon([(tx, bottom - 2), (tx + bw * 0.18, bottom - 2), (tx - bw * 0.04, bottom + S * 0.06)], fill=(255, 255, 255, 255))
        dot_r = S * 0.028
        mid_y = (top + bottom) / 2
        for i, dx in enumerate((-0.15, 0.0, 0.15)):
            px_c = cx + bw * dx
            col = (99, 102, 241, 255) if i != 2 else (56, 189, 248, 255)
            d.ellipse([px_c - dot_r, mid_y - dot_r, px_c + dot_r, mid_y + dot_r], fill=col)
        fg.resize((fg_px, fg_px), Image.Resampling.LANCZOS).save(mdir / "ic_launcher_foreground.png")

    drawable_dir = ROOT / "android" / "app" / "src" / "main" / "res" / "drawable"
    drawable_dir.mkdir(parents=True, exist_ok=True)
    make_icon(192).save(drawable_dir / "splash_icon.png")

    print("Icons generated.")


def generate_keystore():
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    ks_path = ROOT / "android" / "litechat-release.p12"
    if ks_path.exists():
        print("Keystore already exists, keeping it.")
        return
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "LiteChat"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "LiteChat Community"),
    ])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=365 * 30))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    p12 = pkcs12.serialize_key_and_certificates(
        b"litechat",
        key,
        cert,
        None,
        serialization.BestAvailableEncryption(b"litechat123"),
    )
    ks_path.parent.mkdir(parents=True, exist_ok=True)
    ks_path.write_bytes(p12)
    print("Self-signed PKCS12 keystore generated for reproducible APK updates.")


if __name__ == "__main__":
    generate_icons()
    generate_keystore()
