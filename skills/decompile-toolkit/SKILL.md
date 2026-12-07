---
name: decompile-toolkit
description: Decompile, reverse engineer, and inspect bytecodes and binaries across Python (.pyc, PyInstaller exe), JVM (.class, .jar), native Mach-O/ELF binaries, and Web bundles. Use when the user asks to decompile, reverse engineer, inspect bytecode, analyze .pyc, unpack exe, or reverse engineering tasks.
---

# Code Decompilation & Reverse Engineering Toolkit

Reverse engineering turns compiled bytecodes, packed executables, and native binaries back into human-readable source code, disassembly, and structural logic.

## Supported Target Types & Built-in Tool Matrix

| File Type | Primary Built-in Tool | Fallback / Inspection Command |
| :--- | :--- | :--- |
| **Python bytecode (`.pyc`)** | `pycdc <file.pyc>` (Universal native decompyle++) | `pycdas <file.pyc>`, `python3 -m dis <file.pyc>` |
| **PyInstaller Executables** | Extract archive via Python script | Locate entry `.pyc` and decompile with `pycdc` |
| **Mach-O native binaries (`.dylib`, apps)** | `otool`, `nm`, `lipo`, `strings` | `otool -tvV`, `otool -ov`, `swift demangle` |
| **JVM bytecode (`.class`, `.jar`)** | `javap -c -p -v <file.class>` | `jar -tf <file.jar>`, `jar -xf <file.jar>` |
| **Minified Web / JS bundles** | `office-node` / Node.js formatting & AST parse | Extract inline SourceMaps, prettier format |

## Workflow

1. **Identification & Triage (Inspect first)**:
   Never guess the binary format. Inspect headers and magic numbers first:
   ```bash
   file "path/to/target"
   head -c 16 "path/to/target" | xxd
   ```
   - Python bytecode starts with Python magic bytes (e.g. `cb 0d 0d 0a` for Python 3.12).
   - Windows executables start with `4d 5a` (`MZ`).
   - Mach-O binaries start with `cf fa ed fe` (64-bit) or `ca fe ba be` (Universal binary).

2. **Decompilation / Disassembly Execution**:
   - **For Python `.pyc` files**:
     Directly invoke the bundled native decompiler:
     ```bash
     pycdc "target.pyc" > "target_decompiled.py"
     ```
     If `pycdc` outputs partial syntax warnings on newer or unrecognized opcodes, do NOT run `brew install` or `pip search`. Instead, supplement using `pycdas` or Python's native `dis` module to reconstruct the remaining blocks:
     ```bash
     pycdas "target.pyc" | head -n 80
     ```
   - **For Native Mach-O Binaries**:
     - Check architecture slices: `lipo -info binary`
     - Extract exported functions: `nm -gU binary`
     - List dynamic libraries: `otool -L binary`
     - Dump Objective-C / Swift classes: `otool -ov binary`
     - Disassemble specific assembly sections: `otool -tvV binary`
   - **For Java `.class` / `.jar`**:
     Inspect bytecodes and class signatures:
     ```bash
     javap -c -p -v "ClassFile.class"
     ```

3. **Reconstruction & Code Review**:
   - Structure the decompiled output into clean, well-commented source code.
   - Summarize the high-level architecture, key algorithmic routines, and exposed interfaces.
   - Highlight any security-sensitive logic (hardcoded secrets, API endpoints, encryption keys).

4. **Safety & Deliverable**:
   - **Never overwrite the user's original binaries**: Always write decompiled code to a new, clearly named file (e.g., `decompiled_<original_name>.py`).
   - Deliver concise, verifiable findings with clickable file references.
