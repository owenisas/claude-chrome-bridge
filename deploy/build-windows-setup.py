#!/usr/bin/env python3
"""Build the public, pinned Windows setup bundle and its one-line commands.

The installer source keeps its pins as literal defaults. This builder derives every pin from the
verified package (ZIP hash, extension ID from the manifest key, manifest version and build marker,
CA fingerprint from the certificate inside the ZIP, cross-checked against the deployment record),
stamps them into the output copy of the script, reads them back, and hashes the result into the
one-line commands. Nothing is written until every check has passed.
"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent
EXTENSION_NAME = "Hermes browser (Mei)"
GATEWAY = "https://owenisas-NucBox-EVO-X2.local:8866"
DASHBOARD = "https://owenisas-NucBox-EVO-X2.local:9131"
CERTIFICATE_NAME = "EVO-Hermes-Browser-Mei-CA.crt"
FORBIDDEN = {"browser.key", "controller.key", "key.pem", "ca.key", ".fork-key.pem", ".env", "auth.json", "credentials.json", "pairing.json"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SHARE_URL = re.compile(r"^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$")
STAMP_VALUE = re.compile(r"^[A-Za-z0-9 ._:/()+-]{1,200}$")
RESERVED = {"manifest.json", "one-line.txt", "one-line-update.txt", "build-info.json"}
MAX_ZIP_BYTES = 16 * 1024 * 1024  # the installer's download bound and the share server's artifact bound
MAX_SCRIPT_BYTES = 65536  # the one-line command's download bound


def powershell51_safe(pairs):
    """Windows PowerShell 5.1's ConvertFrom-Json throws on empty names and on names that differ only by case."""
    seen = set()
    for key, _ in pairs:
        if key == "" or key.lower() in seen:
            raise ValueError("JSON has an empty or case-colliding key (" + repr(key) + "); Windows PowerShell 5.1 cannot read it")
        seen.add(key.lower())
    return dict(pairs)


def extension_id(key):
    """Chrome's rule: SHA-256 of the DER public key, first 16 bytes, each nibble written as a-p."""
    digest = hashlib.sha256(base64.b64decode("".join(key.split()), validate=True)).digest()[:16]
    return "".join(chr(97 + (byte >> 4)) + chr(97 + (byte & 15)) for byte in digest)


def parse_build(version, version_name, allow_unmarked):
    if not re.fullmatch(r"\d{1,5}(\.\d{1,5}){0,3}", version or ""):
        raise ValueError("Manifest version is not a plain dotted number")
    if not version_name:
        if not allow_unmarked:
            raise ValueError("Package manifest has no version_name build marker; update mode needs one (for example '1.0.102 Hermes build 3'). Use --allow-unmarked-build for a dry run only")
        return version, 0, True
    trailing = re.search(r"(?<!\d)(\d{1,9})\s*$", version_name)
    if not trailing:
        raise ValueError("version_name must end with a build number, for example '1.0.102 Hermes build 3'")
    if not STAMP_VALUE.match(version_name) or "'" in version_name:
        raise ValueError("version_name contains characters the installer cannot pin")
    if int(trailing.group(1)) < 1:
        raise ValueError("Build numbers start at 1; an unmarked package counts as build 0, so build 0 could never update it")
    return version_name, int(trailing.group(1)), False


def inspect_package(source, record, allow_unmarked):
    data = source.read_bytes()
    if len(data) > MAX_ZIP_BYTES:
        raise ValueError("Package exceeds the installer's 16 MiB download bound")
    sha = hashlib.sha256(data).hexdigest()
    if sha != record["sha256"].lower():
        raise ValueError("Mei's verified source package changed")
    total = 0
    with zipfile.ZipFile(source) as archive:
        infos = archive.infolist()
        if len(infos) > 10000:
            raise ValueError("Too many files in the package")
        for info in infos:
            name = info.filename.replace("\\", "/")
            parts = name.split("/")
            leaf = Path(name).name.lower()
            if leaf in FORBIDDEN or leaf.endswith(".pem"):
                raise ValueError("Credential-like file is not allowed in the public package")
            if name.startswith("/") or ".." in parts or "." in parts or re.search(r'[<>:"|?*]', name):
                raise ValueError("Unsafe package path")
            if not (name.startswith("extension/") or name in ("INSTALL.txt", CERTIFICATE_NAME)):
                raise ValueError("The package contains an unexpected file: " + name)
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("Symbolic links are not allowed in the package")
            total += info.file_size
        if total > 134217728:
            raise ValueError("The extracted package is too large")
        if CERTIFICATE_NAME not in archive.namelist():
            raise ValueError("Package is missing the public CA certificate " + CERTIFICATE_NAME)
        configuration = json.loads(archive.read("extension/remote-config.json"), object_pairs_hook=powershell51_safe)
        # The panel's Chat tab talks to Mei's Hermes dashboard through its HTTPS front (bridge/dashboard-tls.mjs).
        # Builds from before the Chat tab have no dashboard; nothing else is allowed in this file.
        if configuration not in ({"api": GATEWAY, "profile": "mei"}, {"api": GATEWAY, "profile": "mei", "dashboard": DASHBOARD}):
            raise ValueError("Remote config must contain only the public profile, gateway and Hermes chat address")
        raw_manifest = archive.read("extension/manifest.json")
        if len(raw_manifest) > 1048576:
            raise ValueError("Manifest is larger than the installer reads")
        manifest = json.loads(raw_manifest, object_pairs_hook=powershell51_safe)
        pem = archive.read(CERTIFICATE_NAME).decode("ascii")
    if manifest.get("name") != EXTENSION_NAME or manifest.get("manifest_version") != 3:
        raise ValueError("Unexpected extension identity in the package manifest")
    if not manifest.get("key"):
        raise ValueError("Package manifest has no key; the extension ID would change on every load")
    blocks = re.findall(r"-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----", pem)
    if len(blocks) != 1:
        raise ValueError("Expected exactly one public CA certificate in the package")
    ca = hashlib.sha256(base64.b64decode("".join(blocks[0].split()), validate=True)).hexdigest().upper()
    expected_ca = record["ca_fingerprint"].replace(":", "").upper()
    if ca != expected_ca:
        raise ValueError("CA fingerprint in the package does not match the deployment record")
    label, number, unmarked = parse_build(manifest.get("version"), manifest.get("version_name"), allow_unmarked)
    return {
        "bytes": len(data), "sha256": sha.upper(), "ca": ca, "extension_id": extension_id(manifest["key"]),
        "version": manifest["version"], "label": label, "number": number, "unmarked": unmarked,
    }


def stamp(script, values):
    """Replace each pinned literal exactly once; refuse anything that is not a single plain match."""
    for key, value in values.items():
        text = str(value)
        if not isinstance(value, int) and not STAMP_VALUE.match(text):
            raise ValueError("Unsafe value for pin " + key)
        replacement = text if isinstance(value, int) else "'" + text + "'"
        pattern = re.compile(r"^([ \t]*" + key + r" = )(?:'[^'\r\n]*'|\d+)([ \t]*\r?)$", re.M)
        if len(pattern.findall(script)) != 1:
            raise ValueError("Installer source must contain exactly one literal pin line for " + key)
        script = pattern.sub(lambda match: match.group(1) + replacement + match.group(2), script)
    return script


def read_pins(script, keys):
    found = {}
    for key in keys:
        match = re.search(r"^[ \t]*" + key + r" = ('([^'\r\n]*)'|\d+)[ \t]*\r?$", script, re.M)
        found[key] = None if not match else (match.group(2) if match.group(2) is not None else int(match.group(1)))
    return found


def one_line(share_url, script_name, digest, update_only):
    return (
        "& { $ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Net.Http; "
        "$h=New-Object Net.Http.HttpClientHandler; $h.UseProxy=$false; $h.AllowAutoRedirect=$false; "
        "$c=New-Object Net.Http.HttpClient -ArgumentList $h; $c.Timeout=[TimeSpan]::FromSeconds(20); "
        f"$c.MaxResponseContentBufferSize={MAX_SCRIPT_BYTES}; try {{$b=$c.GetByteArrayAsync('{share_url}/{script_name}').GetAwaiter().GetResult()}} finally {{$c.Dispose()}}; "
        "$s=[Security.Cryptography.SHA256]::Create(); try {$v=[BitConverter]::ToString($s.ComputeHash($b)).Replace('-','')} finally {$s.Dispose()}; "
        f"if($v -ne '{digest}'){{throw 'Installer hash mismatch; nothing executed'}}; "
        "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($b)))" + (" -UpdateOnly" if update_only else "") + " }"
    )


def build(args):
    deployment_path = args.deployment.resolve()
    deployment = json.loads(deployment_path.read_text())
    record = next(p for p in deployment["packages"] if p["profile"] == "mei")
    source = deployment_path.parent / record["archive"]
    names = {"script": args.script_name, "zip": args.zip_name}
    for label, name in names.items():
        if not SAFE_NAME.match(name) or name.lower() in RESERVED:
            raise ValueError(f"Unsafe or reserved {label} file name")
    if not names["script"].endswith(".ps1") or not names["zip"].endswith(".zip") or names["script"] == names["zip"]:
        raise ValueError("Script name must end .ps1 and ZIP name must end .zip")
    if not SHARE_URL.match(args.share_url):
        raise ValueError("Share URL must be http(s)://host[:port] with no path")
    if args.out.exists():
        raise ValueError("Output folder already exists; choose a new one: " + str(args.out))
    package = inspect_package(source, record, args.allow_unmarked_build)
    if args.expect_extension_id and args.expect_extension_id != package["extension_id"]:
        raise ValueError("Extension ID " + package["extension_id"] + " is not the expected " + args.expect_extension_id)
    if args.expect_build_label and args.expect_build_label != package["label"]:
        raise ValueError("Build label '" + package["label"] + "' is not the expected '" + args.expect_build_label + "'")
    pins = {
        "PackageUri": f"{args.share_url}/{names['zip']}",
        "PackageSha256": package["sha256"],
        "CertificateSha256": package["ca"],
        "ExtensionId": package["extension_id"],
        "Version": package["version"],
        "BuildLabel": package["label"],
        "BuildNumber": package["number"],
    }
    original = args.script_source.read_bytes()
    try:
        text = original.decode("ascii")
    except UnicodeDecodeError:
        raise ValueError("Installer source must be ASCII so Windows PowerShell 5.1 reads it the same way everywhere")
    script_text = stamp(text, pins)
    if read_pins(script_text, pins) != pins:
        raise ValueError("Stamped pins did not read back as written")
    if "param([switch]$UpdateOnly)" not in script_text:
        raise ValueError("Installer source lost its -UpdateOnly switch")
    script = script_text.encode("ascii")
    if len(script) > MAX_SCRIPT_BYTES:
        raise ValueError("Installer exceeds bootstrap download bound")
    digest = hashlib.sha256(script).hexdigest().upper()
    manifest = {
        "/" + names["script"]: {"file": names["script"], "sha256": digest.lower()},
        "/" + names["zip"]: {"file": names["zip"], "sha256": package["sha256"].lower()},
    }
    info = {
        "script_sha256": digest, "script_bytes": len(script), "package_sha256": package["sha256"], "package_bytes": package["bytes"],
        "extension_id": package["extension_id"], "version": package["version"], "build_label": package["label"],
        "build_number": package["number"], "ca_sha256": package["ca"], "unmarked_build": package["unmarked"],
        "package_uri": pins["PackageUri"], "public_routes": sorted(manifest),
    }
    args.out.mkdir(parents=True, exist_ok=False)
    files = {
        names["script"]: script,
        names["zip"]: source.read_bytes(),
        "manifest.json": (json.dumps(manifest, indent=2) + "\n").encode(),
        "one-line.txt": (one_line(args.share_url, names["script"], digest, False) + "\n").encode(),
        "one-line-update.txt": (one_line(args.share_url, names["script"], digest, True) + "\n").encode(),
        "build-info.json": (json.dumps(info, indent=2) + "\n").encode(),
    }
    for name, body in files.items():
        path = args.out / name
        path.write_bytes(body)
        path.chmod(0o644)
    if package["unmarked"]:
        print("WARNING: unmarked build (no version_name). Dry run only; do not publish this bundle.", file=sys.stderr)
    print(json.dumps(info))


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, required=True, help="new output folder (must not exist)")
    parser.add_argument("--deployment", type=Path, default=ROOT / "tmp/remote-hermes/deployment.json", help="deployment record; package paths are relative to its folder")
    parser.add_argument("--script-source", type=Path, default=ROOT / "deploy/mei-browser-setup.ps1")
    parser.add_argument("--script-name", default="mei-browser.ps1", help="output script file and route name (default works with the deployed share server)")
    parser.add_argument("--zip-name", default="mei-browser.zip", help="output package file and route name (default works with the deployed share server)")
    parser.add_argument("--share-url", default="http://192.168.128.125:9130", help="origin of the temporary setup share, no path")
    parser.add_argument("--expect-extension-id", help="fail unless the package's extension ID is this")
    parser.add_argument("--expect-build-label", help="fail unless the package's version_name (or version) is exactly this")
    parser.add_argument("--allow-unmarked-build", action="store_true", help="dry runs only: accept a manifest without version_name (build 0)")
    return parser.parse_args(argv)


if __name__ == "__main__":
    try:
        build(parse_args())
    except (ValueError, KeyError, StopIteration, OSError, zipfile.BadZipFile, json.JSONDecodeError) as error:
        sys.exit("build-windows-setup: " + (str(error) or type(error).__name__))
