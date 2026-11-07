# SignalProof — Technical Debt & Performance Ledger

All findings below are verified directly against the current repository source files on disk with exact 1-based line numbers. Production files have not been speculatively modified.

---

## 1. Full-File Line/Column Substring Array Allocations in `parseCSV()`

- **Location**: `engine.mjs` (lines `136-142`)
- **Category**: Memory Allocation & Parsing Throughput
- **Severity**: Medium

### Technical Analysis & Impact
`parseCSV(text)` (`engine.mjs:136-147`) invokes `line.split(',')` on up to `LIMIT = 32768` rows, allocating 32,768 intermediate 2-element JS arrays on top of the `lines` array. Indexing the single comma delimiter via `line.indexOf(',')` eliminates 32,768 per-row array allocations.

### Proposed Patch (`diff`)
```diff
--- a/engine.mjs
+++ b/engine.mjs
@@ -134,12 +134,17 @@
     throw new Error(`Use ${MIN_SAMPLES} to ${LIMIT} samples.`);
   }
   return lines.map((line, i) => {
-    const cols = line.split(',');
-    if (cols.length !== 2 || cols[0].trim() === '' || cols[1].trim() === '') {
+    const commaIdx = line.indexOf(',');
+    if (commaIdx <= 0 || line.indexOf(',', commaIdx + 1) !== -1) {
       throw new Error(`Invalid CSV row ${i + 2}.`);
     }
-    const time = Number(cols[0]);
-    const val = Number(cols[1]);
+    const left = line.slice(0, commaIdx).trim();
+    const right = line.slice(commaIdx + 1).trim();
+    if (left === '' || right === '') {
+      throw new Error(`Invalid CSV row ${i + 2}.`);
+    }
+    const time = Number(left);
+    const val = Number(right);
     if (!isFiniteNumber(time) || !isFiniteNumber(val)) {
       throw new Error(`Non-numeric CSV row ${i + 2}.`);
     }
```

### Verification
Run `npm.cmd test` to verify all CSV parsing and error-row tests pass.

---

## 2. Unconditional `JSON.stringify(body)` Re-Serialization on Pre-Parsed Objects in Serverless `handler()`

- **Location**: `api/analyze.mjs` (lines `424-426`)
- **Category**: CPU & GC Overhead
- **Severity**: Medium

### Technical Analysis & Impact
In `handler(req, res)` (`api/analyze.mjs:398-426`), when the serverless runtime passes a pre-parsed object `req.body` alongside a valid `Content-Length` header (`<= MAX_REQUEST_BYTES`), line 424 still executes `JSON.stringify(body ?? null)` over up to 32,768 `[time_s, value]` pairs just to re-measure `Buffer.byteLength`.

### Proposed Patch (`diff`)
```diff
--- a/api/analyze.mjs
+++ b/api/analyze.mjs
@@ -421,7 +421,10 @@
     } catch {
       return res.status(400).json({ error: 'Invalid JSON.' });
     }
-  } else if (Buffer.byteLength(JSON.stringify(body ?? null), 'utf8') > MAX_REQUEST_BYTES) {
+  } else if (
+    rawContentLength === undefined &&
+    Buffer.byteLength(JSON.stringify(body ?? null), 'utf8') > MAX_REQUEST_BYTES
+  ) {
     return res.status(413).json({ error: 'Request exceeds 2 MB.' });
   }
 
```

### Verification
Run `npm.cmd test`.
