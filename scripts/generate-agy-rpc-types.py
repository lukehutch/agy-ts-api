#!/usr/bin/env python3
"""Generate src/connections/local/agy-rpc-types.ts from an installed `agy` binary.

`agy` embeds the serialized protobuf descriptors of its local language server. This script finds
them, checks that they are complete, and writes one TypeScript type per message and enum that is
reachable from the LanguageServerService RPCs, in their protobuf-JSON form.

Usage (needs `pip install protobuf`):
    python3 scripts/generate-agy-rpc-types.py [path/to/agy] [output.ts]
"""
import collections
import os
import re
import subprocess
import sys

from google.protobuf import descriptor_pb2, descriptor_pool

SERVICE = "exa.language_server_pb.LanguageServerService"
F = descriptor_pb2.FieldDescriptorProto

# Allowed wire types of each FileDescriptorProto field, in the order protobuf serializes them.
WIRE = {2: {2}, 3: {2}, 4: {2}, 5: {2}, 6: {2}, 7: {2}, 8: {2}, 9: {2}, 10: {0, 2}, 11: {0, 2}, 12: {2}, 14: {0}}
START = re.compile(rb"(?=\x0a([\x01-\xff]{1,2}?)((?:[\w\-]+/)*[\w\-.]+\.proto))")


def varint(buf, pos):
    result = shift = 0
    while True:
        byte = buf[pos]
        pos += 1
        result |= (byte & 127) << shift
        if byte < 128:
            return result, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint too long")


def extract(buf):
    """Return {file name: FileDescriptorProto} for every descriptor embedded in `buf`."""
    files = {}
    for match in START.finditer(buf):
        start = match.start()
        try:
            length, pos = varint(buf, start + 1)
        except (ValueError, IndexError):
            continue
        name = buf[pos:pos + length]
        if pos != match.start(2) or not match.group(2).startswith(name) or not name.endswith(b".proto"):
            continue
        end = pos = pos + length
        last = 1
        while True:
            # Extend field by field while the bytes are still a valid descriptor.
            try:
                tag, nxt = varint(buf, pos)
                field, wire = tag >> 3, tag & 7
                if wire not in WIRE.get(field, ()) or field < last:
                    break
                size, nxt = varint(buf, nxt)
                if wire == 2:
                    nxt += size
                    if nxt > len(buf):
                        break
                fd = descriptor_pb2.FileDescriptorProto.FromString(buf[start:nxt])
                if any(i >= len(fd.dependency) for i in (*fd.public_dependency, *fd.weak_dependency)):
                    break  # The bytes after the descriptor look like an import index, but there is no such import.
            except Exception:
                break
            pos = end = nxt
            last = field
        fd = descriptor_pb2.FileDescriptorProto.FromString(buf[start:end])
        if fd.name not in files or fd.ByteSize() > files[fd.name].ByteSize():
            files[fd.name] = fd
    return files


def extendees(message):
    """Yield the full name of every message that `message`, a file or message descriptor, extends."""
    yield from (e.extendee.lstrip(".") for e in message.extension)
    for nested in getattr(message, "nested_type", getattr(message, "message_type", ())):
        yield from extendees(nested)


def link(files, service):
    """Load the service's file, its imports and the files that extend their messages into a pool.

    Raises if any descriptor is incomplete.
    """
    pool = descriptor_pool.DescriptorPool()
    root = next(f for f in files.values()
                if any(f"{f.package}.{s.name}" == service for s in f.service))
    seen = set()

    def add(name):
        if name in seen:
            return
        seen.add(name)
        fd = descriptor_pb2.FileDescriptorProto()
        fd.CopyFrom(files[name])
        # Options are not needed for the types, and some option files are only partly embedded.
        for dep in fd.dependency:
            if dep in files:
                add(dep)
        pool.Add(fd)

    add(root.name)
    # A file that extends a message is not imported by the message's file. Only options are skipped.
    messages = {f"{files[n].package}.{m.name}" for n in seen for m in files[n].message_type}
    for name in sorted(files):
        if any(e in messages and not e.startswith(("proto2.", "google.protobuf.")) for e in extendees(files[name])):
            add(name)
    return pool, pool.FindServiceByName(service)


def fields_of(message, pool):
    """Return the declared fields and the known extensions of a message."""
    return [*message.fields, *(pool.FindAllExtensions(message) if message.is_extendable else [])]


WELL_KNOWN = {
    "Timestamp": "string", "Duration": "string", "FieldMask": "string",
    "Struct": "Record<string, unknown>", "Value": "unknown", "ListValue": "unknown[]",
    "Any": '{ "@type"?: string; [field: string]: unknown }', "Empty": "Record<string, never>",
    "NullValue": "null", "StringValue": "string", "BytesValue": "string", "BoolValue": "boolean",
    "DoubleValue": "number", "FloatValue": "number", "Int32Value": "number", "UInt32Value": "number",
    "Int64Value": "string", "UInt64Value": "string",
}
SCALAR = {F.TYPE_BOOL: "boolean", F.TYPE_STRING: "string", F.TYPE_BYTES: "string"}
SCALAR.update({t: "string" for t in (F.TYPE_INT64, F.TYPE_UINT64, F.TYPE_FIXED64, F.TYPE_SFIXED64, F.TYPE_SINT64)})
SCALAR.update({t: "number" for t in (F.TYPE_DOUBLE, F.TYPE_FLOAT, F.TYPE_INT32, F.TYPE_UINT32,
                                     F.TYPE_FIXED32, F.TYPE_SFIXED32, F.TYPE_SINT32)})
# Packages whose types keep their short name when another package has a type with the same name.
PREFERRED = ["exa.language_server_pb", "exa.cortex_pb", "exa.codeium_common_pb", "gemini_coder"]
RESERVED = {"Record", "Map", "Array", "Date", "Error", "Object", "Function", "Promise", "String", "Number", "Boolean"}


def collect(service, pool):
    """Return every message and enum reachable from the service, keyed by full name."""
    types, todo = {}, [m for r in service.methods for m in (r.input_type, r.output_type)]
    while todo:
        t = todo.pop()
        if t is None or t.full_name in types or t.file.package == "google.protobuf":
            continue
        if not (hasattr(t, "GetOptions") and getattr(t, "fields", None) is not None and t.GetOptions().map_entry):
            types[t.full_name] = t
        for f in fields_of(t, pool) if hasattr(t, "fields") else []:
            todo += [f.message_type, f.enum_type]
    return types


def assign_names(types):
    groups = collections.defaultdict(list)
    for full, t in types.items():
        groups[full[len(t.file.package) + 1:].replace(".", "_")].append(full)
    names = {}
    for short, fulls in groups.items():
        rank = lambda n: PREFERRED.index(types[n].file.package) if types[n].file.package in PREFERRED else 99
        fulls.sort(key=lambda n: (rank(n), n))
        for i, full in enumerate(fulls):
            keep = i == 0 and short not in RESERVED and (len(fulls) == 1 or rank(full) < 99)
            package = types[full].file.package
            prefix = "" if keep else "".join(w.capitalize() for w in re.split(r"[._]", package)) + "_"
            names[full] = prefix + short
    assert len(set(names.values())) == len(names), "generated type names must be unique"
    return names


def field_type(f, names):
    if f.message_type is not None:
        t = f.message_type
        if t.GetOptions().map_entry:
            return f"Record<string, {field_type(t.fields_by_name['value'], names)}>"
        base = WELL_KNOWN[t.name] if t.file.package == "google.protobuf" else names[t.full_name]
    elif f.enum_type is not None:
        t = f.enum_type
        base = WELL_KNOWN[t.name] if t.file.package == "google.protobuf" else names[t.full_name]
    else:
        base = SCALAR[f.type]
    return f"Array<{base}>" if f.is_repeated else base


def key(name):
    return name if re.fullmatch(r"[A-Za-z_$][\w$]*", name) else f'"{name}"'


def render(pool, service, version):
    types = collect(service, pool)
    names = assign_names(types)
    out = [
        "/**",
        " * Types of every RPC of agy's local language server, in protobuf-JSON form.",
        " *",
        " * GENERATED by scripts/generate-agy-rpc-types.py. Do not edit by hand.",
        f" * Source: the protobuf descriptors embedded in agy {version}.",
        " *",
        " * JSON rules: 64-bit integers, bytes (base64), timestamps (RFC 3339) and durations (\"1.5s\") are",
        " * strings. The server leaves out fields that hold their default value, so every field is optional.",
        " * At most one field with the same `oneof` name may be set. The name of an extension field is in",
        " * square brackets.",
        " *",
        " * @module",
        " */",
        "",
    ]

    groups = [("AgyUnaryRpcs", "RPCs with one request and one response, for `AgyHub.call`.", (False, False)),
              ("AgyServerStreamRpcs", "RPCs that return a stream of responses, for `AgyHub.stream`.", (False, True)),
              ("AgyClientStreamRpcs", "RPCs that take a stream of requests, for `AgyHub.clientStream`.", (True, False))]
    count = 0
    for name, doc, kind in groups:
        out += [f"/** {doc} */", f"export interface {name} {{"]
        for m in sorted(service.methods, key=lambda m: m.name):
            if (m.client_streaming, m.server_streaming) != kind:
                continue
            count += 1
            if m.GetOptions().deprecated:
                out.append("  /** @deprecated Marked deprecated in agy's own schema. */")
            ref = [WELL_KNOWN[t.name] if t.file.package == "google.protobuf" else names[t.full_name]
                   for t in (m.input_type, m.output_type)]
            out.append(f"  {m.name}: {{ request: {ref[0]}; response: {ref[1]} }};")
        out += ["}", ""]
    assert count == len(service.methods), "an RPC has a streaming kind this script does not handle"

    model = next(t for n, t in types.items() if n == "exa.codeium_common_pb.Model")
    out += ["/** Numeric values of the `Model` enum. The voice socket takes the model as a number. */",
            "export const AGY_MODEL_NUMBERS: Readonly<Record<string, number>> = {"]
    out += [f"  {v.name}: {v.number}," for v in model.values] + ["};", ""]

    for full in sorted(types, key=lambda n: names[n]):
        t = types[full]
        out.append(f"/** `{full}` */")
        if not hasattr(t, "fields"):
            out.append(f"export type {names[full]} =")
            out += [f'  | "{v.name}"' for v in t.values]
            out[-1] += ";"
        elif not t.fields and not t.is_extendable:
            out.append(f"export type {names[full]} = Record<string, never>;")
        else:
            out.append(f"export interface {names[full]} {{")
            for f in fields_of(t, pool):
                notes = []
                if f.GetOptions().deprecated:
                    notes.append("@deprecated")
                one = f.containing_oneof
                if one is not None and len(one.fields) > 1:
                    notes.insert(0, f"oneof `{one.name}`")
                if notes:
                    out.append(f"  /** {' '.join(notes)} */")
                name = f"[{f.full_name}]" if f.is_extension else f.json_name
                out.append(f"  {key(name)}?: {field_type(f, names)};")
            out.append("}")
        out.append("")
    return "\n".join(out), len(types), count


def main():
    binary = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.local/bin/agy")
    here = os.path.dirname(os.path.abspath(__file__))
    target = sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, "../src/connections/local/agy-rpc-types.ts")
    with open(binary, "rb") as f:
        files = extract(f.read())
    version = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=30).stdout.strip()
    text, n_types, n_rpcs = render(*link(files, SERVICE), version or "(unknown version)")
    with open(target, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"{n_rpcs} RPCs and {n_types} types from agy {version} -> {os.path.normpath(target)}")


if __name__ == "__main__":
    main()
