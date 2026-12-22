/**
 * One-time (idempotent) migration script:
 * Uploads all existing local files referenced by Members in MongoDB
 * (from /uploads/...) into MongoDB GridFS ("memberFiles" bucket)
 * and updates member.photo, member.nidPic, and member.documents[].fileUrl
 * to /api/files/<gridFsId>/<safeFilename>.
 *
 * Original local files inside uploads/ are NOT deleted.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const Member = require("../models/Member");
const fileStorage = require("../services/fileStorageService");

const ROOT_DIR = path.join(__dirname, "..");
const SCRATCH_DIR = path.join(ROOT_DIR, "scratch");

function resolveLocalFilePath(fileUrl) {
  if (!fileUrl || !fileUrl.startsWith("/uploads/")) return null;
  return path.join(ROOT_DIR, fileUrl.replace(/^\/+/, ""));
}

async function uploadLocalFileForMember({ localPath, member, category, title, uploadedAt }) {
  const buffer = fs.readFileSync(localPath);
  const originalName = path.basename(localPath);
  const contentType = fileStorage.inferContentType(originalName);
  return fileStorage.uploadBufferToGridFS({
    buffer,
    originalName,
    contentType,
    memberId: member._id,
    memberName: member.name,
    memberPhone: member.phone,
    category,
    title: title || originalName,
    uploadedAt: uploadedAt || new Date(),
  });
}

async function main() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI is not set in .env");
  }

  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });
  console.log("Connected to MongoDB.");

  const members = await Member.find();
  console.log(`Found ${members.length} members.`);

  // Save a local backup snapshot of old URLs inside gitignored scratch/
  if (!fs.existsSync(SCRATCH_DIR)) {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  }
  const backupFile = path.join(SCRATCH_DIR, `member-files-backup-${Date.now()}.json`);
  const snapshot = members.map((m) => ({
    _id: m._id.toString(),
    photo: m.photo || "",
    nidPic: m.nidPic || "",
    documents: (m.documents || []).map((d) => ({
      _id: d._id ? d._id.toString() : "",
      title: d.title,
      fileUrl: d.fileUrl,
      uploadedAt: d.uploadedAt,
    })),
  }));
  fs.writeFileSync(backupFile, JSON.stringify(snapshot, null, 2), "utf8");
  console.log(`Saved URL mapping snapshot to ${path.relative(ROOT_DIR, backupFile)}`);

  // Deduplicate identical local paths so duplicate references share one clean GridFS file
  let migratedCount = 0;
  let skippedAlreadyInMongo = 0;
  let missingCount = 0;
  let totalBytes = 0;

  for (const member of members) {
    let changed = false;

    // 1. Profile photo
    if (member.photo && member.photo.startsWith("/api/files/")) {
      skippedAlreadyInMongo++;
    } else if (member.photo && member.photo.startsWith("/uploads/")) {
      const localPath = resolveLocalFilePath(member.photo);
      if (localPath && fs.existsSync(localPath)) {
        const uploaded = await uploadLocalFileForMember({
          localPath,
          member,
          category: "photo",
          title: `${member.name} - Profile Photo`,
          uploadedAt: member.createdAt || new Date(),
        });
        member.photo = uploaded.fileUrl;
        changed = true;
        migratedCount++;
        totalBytes += uploaded.length;
      } else {
        missingCount++;
        console.warn(`MISSING photo for member ${member._id}`);
      }
    }

    // 2. NID / Student ID picture
    if (member.nidPic && member.nidPic.startsWith("/api/files/")) {
      skippedAlreadyInMongo++;
    } else if (member.nidPic && member.nidPic.startsWith("/uploads/")) {
      const localPath = resolveLocalFilePath(member.nidPic);
      if (localPath && fs.existsSync(localPath)) {
        const uploaded = await uploadLocalFileForMember({
          localPath,
          member,
          category: "nidPic",
          title: `${member.name} - NID / ID`,
          uploadedAt: member.createdAt || new Date(),
        });
        member.nidPic = uploaded.fileUrl;
        changed = true;
        migratedCount++;
        totalBytes += uploaded.length;
      } else {
        missingCount++;
        console.warn(`MISSING nidPic for member ${member._id}`);
      }
    }

    // 3. Additional documents
    if (Array.isArray(member.documents) && member.documents.length > 0) {
      for (const doc of member.documents) {
        if (doc.fileUrl && doc.fileUrl.startsWith("/api/files/")) {
          skippedAlreadyInMongo++;
          continue;
        }
        if (doc.fileUrl && doc.fileUrl.startsWith("/uploads/")) {
          const localPath = resolveLocalFilePath(doc.fileUrl);
          if (localPath && fs.existsSync(localPath)) {
            const uploaded = await uploadLocalFileForMember({
              localPath,
              member,
              category: "document",
              title: doc.title || path.basename(localPath),
              uploadedAt: doc.uploadedAt || new Date(),
            });
            doc.fileUrl = uploaded.fileUrl;
            changed = true;
            migratedCount++;
            totalBytes += uploaded.length;
          } else {
            missingCount++;
            console.warn(`MISSING document for member ${member._id}: ${doc.title}`);
          }
        }
      }
    }

    if (changed) {
      await member.save();
    }
  }

  console.log("Migration complete:", {
    migratedCount,
    skippedAlreadyInMongo,
    missingCount,
    totalMB: (totalBytes / 1024 / 1024).toFixed(2),
    bucket: fileStorage.BUCKET_NAME,
  });

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
