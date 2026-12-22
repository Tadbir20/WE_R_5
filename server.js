require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const apiRoutes = require("./routes/api");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);

// Middleware
app.use(cors());
app.use(express.json());

// Cached MongoDB Connection (safe for serverless cold starts)
let dbConnectPromise = null;

async function connectDB() {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI is not defined in environment variables!");
  }

  if (!dbConnectPromise) {
    dbConnectPromise = mongoose
      .connect(mongoUri, { serverSelectionTimeoutMS: 10000 })
      .then((conn) => {
        console.log("MongoDB connected successfully.");
        return conn;
      })
      .catch((err) => {
        dbConnectPromise = null;
        throw err;
      });
  }

  return dbConnectPromise;
}

// Serve static frontend files (html, css, js)
app.use(express.static(__dirname));
app.use(
  "/uploads",
  express.static(IS_VERCEL ? path.join("/tmp", "uploads") : path.join(__dirname, "uploads"))
);

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Ensure MongoDB is connected before handling API requests
app.use("/api", async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error("MongoDB connection error:", err.message);
    res.status(500).json({
      error: "Database connection failed",
      details: err.message,
    });
  }
});

// API Routes
app.use("/api", apiRoutes);

// Friendly error handler for Multer upload errors (e.g., file > 4MB)
app.use("/api", (err, req, res, next) => {
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: "ফাইলের সাইজ সর্বোচ্চ 4MB হতে পারে! দয়া করে ছোট ছবি/ফাইল আপলোড করুন।",
    });
  }
  if (err) {
    console.error("API error:", err.message);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
  next();
});

// Local server startup (skipped when imported by Vercel serverless runtime)
async function startServer() {
  try {
    await connectDB();

    if (!IS_VERCEL) {
      const backupService = require("./services/backupService");
      try {
        const backedUp = await backupService.backupLast12Months();
        console.log(`Auto-backup initialized for last 12 months: ${backedUp.join(", ")}`);
      } catch (backupErr) {
        console.error("Initial backup error:", backupErr);
      }

      // Schedule daily backup check (every 24 hours)
      setInterval(async () => {
        try {
          await backupService.backupLast12Months();
          console.log("Daily 12-month rolling backup completed.");
        } catch (e) {
          console.error("Daily backup error:", e);
        }
      }, 24 * 60 * 60 * 1000);
    }

    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = app;
