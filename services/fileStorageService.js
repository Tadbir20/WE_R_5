const path = require("path");
const { Readable } = require("stream");
const mongoose = require("mongoose");

const BUCKET_NAME = "memberFiles";

const MIME_MAP = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain; charset=utf-8",
};

function getBucket() {
  if (!mongoose.connection || mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    throw new Error("MongoDB connection is not ready for GridFS operations.");
  }
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
    bucketName: BUCKET_NAME,
  });
}

function inferContentType(filenameOrPath, fallback = "application/octet-stream") {
  const ext = path.extname(String(filenameOrPath || "")).toLowerCase();
  return MIME_MAP[ext] || fallback;
}

// Produces a URL-safe, quote-free filename preserving extension (e.g. "my-photo.jpg")
function sanitizeFileName(originalName = "file") {
  const base = path.basename(String(originalName || "file"));
  const ext = path.extname(base).toLowerCase().replace(/[^a-z0-9.]/g, "");
  const nameWithoutExt = path
    .basename(base, path.extname(base))
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

  return `${nameWithoutExt || "file"}${ext}`;
}

function buildStructuredFilename({ memberId, memberPhone, category, originalName }) {
  const safeOriginal = sanitizeFileName(originalName);
  const folderKey = String(memberId || memberPhone || "unassigned")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 40) || "unassigned";
  const safeCategory = String(category || "document").replace(/[^a-zA-Z0-9_-]/g, "") || "document";
  return `members/${folderKey}/${safeCategory}-${Date.now()}-${safeOriginal}`;
}

function buildFileUrl(fileId, originalName) {
  const safeOriginal = sanitizeFileName(originalName);
  return `/api/files/${fileId.toString()}/${safeOriginal}`;
}

function extractFileIdFromUrl(fileUrl) {
  if (!fileUrl || typeof fileUrl !== "string") return null;
  const match = fileUrl.match(/^\/api\/files\/([a-fA-F0-9]{24})(?:\/|$|\?)/);
  return match ? match[1] : null;
}

function uploadBufferToGridFS({
  buffer,
  originalName,
  contentType,
  memberId = "",
  memberName = "",
  memberPhone = "",
  category = "document",
  title = "",
  uploadedAt = new Date(),
}) {
  return new Promise((resolve, reject) => {
    if (!buffer || !Buffer.isBuffer(buffer)) {
      return reject(new Error("Invalid file buffer for GridFS upload."));
    }

    let bucket;
    try {
      bucket = getBucket();
    } catch (err) {
      return reject(err);
    }

    const safeOriginal = sanitizeFileName(originalName);
    const resolvedContentType = contentType || inferContentType(originalName);
    const structuredFilename = buildStructuredFilename({
      memberId,
      memberPhone,
      category,
      originalName: safeOriginal,
    });

    const metadata = {
      memberId: memberId ? String(memberId) : "",
      memberName: memberName || "",
      memberPhone: memberPhone || "",
      category: category || "document",
      originalName: originalName || safeOriginal,
      safeName: safeOriginal,
      contentType: resolvedContentType,
      title: title || originalName || safeOriginal,
      uploadedAt: uploadedAt instanceof Date ? uploadedAt : new Date(uploadedAt),
    };

    const uploadStream = bucket.openUploadStream(structuredFilename, {
      metadata,
    });

    uploadStream.on("error", reject);
    uploadStream.on("finish", () => {
      const fileId = uploadStream.id;
      resolve({
        fileId: fileId.toString(),
        filename: structuredFilename,
        safeName: safeOriginal,
        fileUrl: buildFileUrl(fileId, safeOriginal),
        contentType: resolvedContentType,
        length: buffer.length,
      });
    });

    Readable.from(buffer).pipe(uploadStream);
  });
}

async function deleteFileById(fileId) {
  if (!fileId || !mongoose.Types.ObjectId.isValid(fileId)) {
    return false;
  }
  const bucket = getBucket();
  try {
    await bucket.delete(new mongoose.Types.ObjectId(fileId));
    return true;
  } catch (err) {
    // Ignore missing file errors so cleanup never blocks record deletion
    if (String(err.message || "").toLowerCase().includes("file not found")) {
      return false;
    }
    throw err;
  }
}

async function deleteFileByUrl(fileUrl) {
  const fileId = extractFileIdFromUrl(fileUrl);
  if (!fileId) return false;
  return deleteFileById(fileId);
}

async function getFileInfoAndStream(fileId) {
  if (!fileId || !mongoose.Types.ObjectId.isValid(fileId)) {
    return null;
  }
  const objectId = new mongoose.Types.ObjectId(fileId);
  const bucket = getBucket();
  const files = await bucket.find({ _id: objectId }).limit(1).toArray();
  if (!files || files.length === 0) {
    return null;
  }
  const fileDoc = files[0];
  const stream = bucket.openDownloadStream(objectId);
  return { fileDoc, stream };
}

async function listMemberFiles(memberId) {
  if (!memberId) return [];
  const bucket = getBucket();
  const files = await bucket
    .find({ "metadata.memberId": String(memberId) })
    .sort({ uploadDate: -1 })
    .toArray();

  return files.map((f) => {
    const safeName = f.metadata?.safeName || sanitizeFileName(f.filename);
    return {
      fileId: f._id.toString(),
      filename: f.filename,
      category: f.metadata?.category || "document",
      originalName: f.metadata?.originalName || safeName,
      title: f.metadata?.title || safeName,
      contentType: f.metadata?.contentType || inferContentType(f.filename),
      sizeKb: Number((f.length / 1024).toFixed(1)),
      fileUrl: buildFileUrl(f._id, safeName),
      uploadedAt: f.metadata?.uploadedAt || f.uploadDate,
    };
  });
}

module.exports = {
  BUCKET_NAME,
  inferContentType,
  sanitizeFileName,
  buildStructuredFilename,
  buildFileUrl,
  extractFileIdFromUrl,
  uploadBufferToGridFS,
  deleteFileById,
  deleteFileByUrl,
  getFileInfoAndStream,
  listMemberFiles,
};
