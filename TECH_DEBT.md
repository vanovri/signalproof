# signalproof: performance and technical debt

Source crosscheck: 2026-11-08 WIB. Locations refer to the current production files. The unified diffs below are proposals only. Production code has not been changed. No elapsed-time improvement is claimed without measurement.

## 1. Avoid allocating a two-element split array for every CSV row

Location: engine.mjs:125-147.

parseCSV validates a bounded two-column format but line.split allocates an intermediate array for each row. Locating the only comma can remove that array allocation. Time complexity remains O(total CSV characters); string slices and final row arrays still allocate. Benchmark before assigning a throughput benefit.

```diff
diff --git a/engine.mjs b/engine.mjs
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

Validation: Retain BOM, mixed newline, blank field, extra comma, non-finite value and exact row-number tests. Compare valid parsed rows and error messages byte-for-byte.

## Crosscheck decisions

The old API proposal trusted a supplied Content-Length to skip measuring a pre-parsed object. It has been withdrawn because that header is not a reliable substitute for enforcing the actual body-size boundary. Keep the current size guard.
