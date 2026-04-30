const express = require("express");
const cors    = require("cors");
const { Firestore } = require("@google-cloud/firestore");

const app = express();
app.use(cors({ origin: "*" }));
app.use(express.json());

const db = new Firestore({
  projectId:   "data-enclave-dev-488920",
  keyFilename: "./colab-key-new.json",
  databaseId:  "llm-output",
});

// ── LIST RUNS ─────────────────────────────────────────────────
// Reads from insights for run metadata (timestamp, model, fields extracted)
app.get("/api/runs", async (req, res) => {
  try {
    const snap = await db.collection("insights").orderBy("timestamp", "desc").get();
    res.json(snap.docs.map(d => ({
      id:                     d.id,
      timestamp:              d.data().timestamp,
      model:                  d.data().model,
      total_fields_extracted: d.data().total_fields_extracted,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET RUN DETAILS (Case Record tab) ─────────────────────────
app.get("/api/runs/:runId", async (req, res) => {
  try {
    const doc = await db.collection("insights").doc(req.params.runId).get();
    if (!doc.exists) return res.status(404).json({ error: "Run not found" });
    res.json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET RUN STATS (inference strip in Case Record tab) ────────
app.get("/api/runs/:runId/stats", async (req, res) => {
  try {
    const doc = await db.collection("inference_logs").doc(req.params.runId).get();
    if (!doc.exists) return res.status(404).json({ error: "Stats not found" });
    res.json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET SNAPSHOT FILTER VALUES ────────────────────────────────
// Returns the distinct filter values pre-computed by aggregate.py
// for the selected run — drives the dropdown options in the UI.
app.get("/api/runs/:runId/filters", async (req, res) => {
  try {
    const doc = await db.collection("aggregated_insights").doc(req.params.runId).get();
    if (!doc.exists) return res.status(404).json({ error: "Snapshot not found" });
    res.json(doc.data().filter_values || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET ANALYTICS SLICE ───────────────────────────────────────
// Reads the pre-computed slice from aggregated_insights for the
// selected run + filter combination. Zero computation at request time.
//
// Query params:
//   run_id         — which run's snapshot to read (required)
//   petition_type  — filter value or "All"
//   service_center — filter value or "All"
//   filing_year    — filter value or "All"
//   officer        — filter value or "All Officers"
app.get("/api/analytics", async (req, res) => {
  try {
    const {
      run_id,
      petition_type  = "All",
      service_center = "All",
      filing_year    = "All",
      officer        = "All Officers",
    } = req.query;

    if (!run_id) return res.status(400).json({ error: "run_id is required" });

    // Load the snapshot document for this run
    const doc = await db.collection("aggregated_insights").doc(run_id).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "No aggregated_insights found for this run. Run the pipeline first." });
    }

    const snapshot = doc.data();
    const slices   = snapshot.slices || {};

    // Build the slice key — must match exactly what aggregate.py wrote
    const SENTINEL = "__all__";
    const pt = (petition_type  === "All")            ? SENTINEL : petition_type;
    const sc = (service_center === "All")            ? SENTINEL : service_center;
    const fy = (filing_year    === "All")            ? SENTINEL : parseInt(filing_year);
    const of = (officer        === "All Officers")   ? SENTINEL : officer;

    const key = `pt=${pt}|sc=${sc}|fy=${fy}|of=${of}`;

    if (!slices[key]) {
      // Fallback to the all-data slice if the combination doesn't exist
      const fallbackKey = `pt=${SENTINEL}|sc=${SENTINEL}|fy=${SENTINEL}|of=${SENTINEL}`;
      const fallback    = slices[fallbackKey];
      if (!fallback) return res.status(404).json({ error: `Slice not found: ${key}` });
      return res.json({ ...fallback, _fallback: true, _key: key });
    }

    res.json({ ...slices[key], _key: key });

  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── LIST AVAILABLE SNAPSHOTS ──────────────────────────────────
// Returns all runs that have a pre-computed aggregated_insights doc.
// Used to mark which runs in the dropdown are "ready" for the dashboard.
app.get("/api/snapshots", async (req, res) => {
  try {
    const snap = await db.collection("aggregated_insights").orderBy("timestamp", "desc").get();
    res.json(snap.docs.map(d => ({
      run_id:    d.data().run_id,
      timestamp: d.data().timestamp,
      app_count: d.data().app_count,
      model:     d.data().model,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── LIST PROCESSED APPLICATIONS (Case Record dropdown) ────────
// Returns all docs from processed_applications sorted newest first.
app.get("/api/processed-applications", async (req, res) => {
  try {
    const snap = await db.collection("processed_applications").get();
    const apps = snap.docs.map(d => {
      const data = d.data();
      return {
        id:             d.id,
        last_updated:   data.last_updated   || null,
        processed_docs: data.processed_docs || [],
        run_id:         data.run_id         || null,
        fields:         data.fields         || {},
      };
    });
    // Sort newest first
    apps.sort((a, b) => {
      const da = a.last_updated ? new Date(a.last_updated) : 0;
      const db_ = b.last_updated ? new Date(b.last_updated) : 0;
      return db_ - da;
    });
    res.json(apps);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET INSIGHT TEXT FOR A RUN ────────────────────────────────
// Returns the insight string for a given run and insight type.
app.get("/api/runs/:runId/insight", async (req, res) => {
  try {
    const { type = "outcomes" } = req.query;
    const doc = await db.collection("aggregated_insights").doc(req.params.runId).get();
    if (!doc.exists) return res.status(404).json({ error: "Not found" });
    const data = doc.data();
    const text = data[`${type}_insight`] || data.insight || null;
    res.json({ text });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(8080, "127.0.0.1", () => console.log("API running on http://127.0.0.1:8080"));
