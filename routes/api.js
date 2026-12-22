const express = require("express");
const router = express.Router();
const multer = require("multer");

const Member = require("../models/Member");
const Deposit = require("../models/Deposit");
const Expense = require("../models/Expense");
const Meal = require("../models/Meal");
const Setting = require("../models/Setting");
const backupService = require("../services/backupService");
const fileStorage = require("../services/fileStorageService");

const IS_VERCEL = Boolean(process.env.VERCEL);

// Configure Multer in memory (stores uploaded files directly in MongoDB GridFS, zero disk writes)
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4MB (safe under Vercel's 4.5MB serverless request limit)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// Helper: Serve a file stored in MongoDB GridFS
async function serveGridFsFile(req, res) {
  try {
    const result = await fileStorage.getFileInfoAndStream(req.params.id);
    if (!result) {
      return res.status(404).json({ error: "File not found" });
    }

    const { fileDoc, stream } = result;
    const contentType =
      fileDoc.metadata?.contentType ||
      fileDoc.contentType ||
      fileStorage.inferContentType(fileDoc.filename);
    const safeName =
      fileDoc.metadata?.safeName ||
      fileStorage.sanitizeFileName(fileDoc.filename);
    const disposition = req.query.download === "1" ? "attachment" : "inline";

    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `${disposition}; filename="${safeName}"`);
    res.setHeader("Content-Length", String(fileDoc.length));
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    stream.on("error", (streamErr) => {
      console.error("GridFS stream error:", streamErr.message);
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to read file from database" });
      } else {
        res.end();
      }
    });

    stream.pipe(res);
  } catch (err) {
    console.error("Error serving GridFS file:", err.message);
    res.status(500).json({ error: err.message });
  }
}

// ----- MongoDB GridFS File Serving API -----
router.get("/files/:id", serveGridFsFile);
router.get("/files/:id/:filename", serveGridFsFile);

// ----- Members API -----
router.get("/members", async (req, res) => {
  try {
    res.json(await Member.find());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get members with active status for a specific month (YYYY-MM)
router.get("/members/month/:month", async (req, res) => {
  try {
    const month = req.params.month;
    const allMembers = await Member.find().lean();
    const mapped = allMembers.map((m) => {
      const activeList = Array.isArray(m.activeMonths) ? m.activeMonths : [];
      return {
        ...m,
        id: m._id.toString(),
        isActive: activeList.includes(month),
      };
    });
    res.json({
      month,
      totalCount: mapped.length,
      activeCount: mapped.filter((m) => m.isActive).length,
      members: mapped,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Set active members for a specific month (Admin Only)
router.post("/members/month/:month/set-active", async (req, res) => {
  try {
    const month = req.params.month;
    const { activeMemberIds, memberId, isActive } = req.body;

    // Single member toggle
    if (memberId && typeof isActive === "boolean") {
      const member = await Member.findById(memberId);
      if (!member) return res.status(404).json({ error: "সদস্য পাওয়া যায়নি" });
      if (!Array.isArray(member.activeMonths)) member.activeMonths = [];

      if (isActive) {
        if (!member.activeMonths.includes(month)) {
          member.activeMonths.push(month);
        }
      } else {
        member.activeMonths = member.activeMonths.filter((m) => m !== month);
      }
      await member.save();
      return res.json({ success: true, member, month });
    }

    // Bulk update for all members in the month
    if (Array.isArray(activeMemberIds)) {
      const allMembers = await Member.find();
      for (const m of allMembers) {
        if (!Array.isArray(m.activeMonths)) m.activeMonths = [];
        const isSelected = activeMemberIds.includes(m._id.toString());
        if (isSelected && !m.activeMonths.includes(month)) {
          m.activeMonths.push(month);
          await m.save();
        } else if (!isSelected && m.activeMonths.includes(month)) {
          m.activeMonths = m.activeMonths.filter((item) => item !== month);
          await m.save();
        }
      }
      return res.json({ success: true, month, activeMemberIds });
    }

    res.status(400).json({ error: "Invalid payload" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/members/:id", async (req, res) => {
  try {
    const member = await Member.findById(req.params.id);
    if (!member) return res.status(404).json({ error: "Member not found" });
    res.json(member);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Register or Add Member (Handles new members and re-joining old members)
router.post("/members", upload.single("nidPicFile"), async (req, res) => {
  try {
    const {
      name,
      phone,
      room,
      pin,
      fatherName,
      fatherPhone,
      presentAddress,
      activeMonth,
    } = req.body;
    const currentMonth = activeMonth || new Date().toISOString().slice(0, 7);

    // Check if phone already registered (Existing member re-registering)
    const existingMember = await Member.findOne({ phone: phone ? phone.trim() : "" });
    if (existingMember) {
      if (!Array.isArray(existingMember.activeMonths)) existingMember.activeMonths = [];
      if (!existingMember.activeMonths.includes(currentMonth)) {
        existingMember.activeMonths.push(currentMonth);
      }
      if (room) existingMember.room = room;
      if (name) existingMember.name = name;
      if (pin) existingMember.pin = pin;
      if (fatherName) existingMember.fatherName = fatherName;
      if (fatherPhone) {
        existingMember.fatherPhone = fatherPhone;
        existingMember.emergencyContact = fatherPhone;
      }
      if (presentAddress) {
        existingMember.presentAddress = presentAddress;
        existingMember.address = presentAddress;
      }

      if (req.file) {
        const oldNidPic = existingMember.nidPic;
        const uploaded = await fileStorage.uploadBufferToGridFS({
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          contentType: req.file.mimetype,
          memberId: existingMember._id,
          memberName: existingMember.name,
          memberPhone: existingMember.phone,
          category: "nidPic",
          title: `${existingMember.name} - NID / ID`,
        });
        existingMember.nidPic = uploaded.fileUrl;
        await existingMember.save();
        if (oldNidPic) {
          fileStorage.deleteFileByUrl(oldNidPic).catch(console.error);
        }
      } else {
        if (req.body.nidPic) existingMember.nidPic = req.body.nidPic;
        await existingMember.save();
      }

      return res.json({
        ...existingMember.toObject(),
        isExistingMember: true,
        message: `স্বাগতম! আপনি ইতিপূর্বে রেজিস্টার্ড সদস্য (${existingMember.name})। আপনার একাউন্ট ${currentMonth} মাসের জন্য সক্রিয় করা হয়েছে।`,
      });
    }

    // New member registration (create instance first so GridFS file is grouped under newMember._id)
    const memberData = {
      ...req.body,
      name: name ? name.trim() : "",
      phone: phone ? phone.trim() : "",
      room: room || "অনির্ধারিত",
      pin: pin || "1234",
      fatherName: fatherName || "",
      fatherPhone: fatherPhone || "",
      emergencyContact: fatherPhone || req.body.emergencyContact || "",
      presentAddress: presentAddress || "",
      address: presentAddress || req.body.address || "",
      nidPic: req.body.nidPic || "",
      activeMonths:
        Array.isArray(req.body.activeMonths) && req.body.activeMonths.length > 0
          ? req.body.activeMonths
          : [currentMonth],
    };
    const newMember = new Member(memberData);

    if (req.file) {
      const uploaded = await fileStorage.uploadBufferToGridFS({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        contentType: req.file.mimetype,
        memberId: newMember._id,
        memberName: newMember.name,
        memberPhone: newMember.phone,
        category: "nidPic",
        title: `${newMember.name} - NID / ID`,
      });
      newMember.nidPic = uploaded.fileUrl;
    }

    await newMember.save();
    res.json(newMember);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update Member details (supports multipart file upload and JSON)
router.put("/members/:id", upload.single("nidPicFile"), async (req, res) => {
  try {
    const updateData = { ...req.body };
    let oldNidPic = "";

    if (req.file) {
      const existing = await Member.findById(req.params.id).lean();
      if (!existing) return res.status(404).json({ error: "Member not found" });
      oldNidPic = existing.nidPic || "";

      const uploaded = await fileStorage.uploadBufferToGridFS({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        contentType: req.file.mimetype,
        memberId: existing._id,
        memberName: updateData.name || existing.name,
        memberPhone: updateData.phone || existing.phone,
        category: "nidPic",
        title: `${updateData.name || existing.name} - NID / ID`,
      });
      updateData.nidPic = uploaded.fileUrl;
    }

    if (updateData.fatherPhone) {
      updateData.emergencyContact = updateData.fatherPhone;
    }
    if (updateData.presentAddress) {
      updateData.address = updateData.presentAddress;
    }

    const updated = await Member.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      returnDocument: "after",
    });

    if (oldNidPic && req.file) {
      fileStorage.deleteFileByUrl(oldNidPic).catch(console.error);
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List all files stored in MongoDB GridFS for a specific member
router.get("/members/:id/files", async (req, res) => {
  try {
    const files = await fileStorage.listMemberFiles(req.params.id);
    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload Photo / NID / Document for a Member (stored permanently in MongoDB GridFS)
router.post(
  "/members/:id/upload",
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "কোনো ফাইল সিলেক্ট করা হয়নি!" });
      }

      const member = await Member.findById(req.params.id);
      if (!member) return res.status(404).json({ error: "Member not found" });

      const uploadType = req.body.uploadType || "photo"; // 'photo', 'nidPic', 'document'
      const title =
        uploadType === "photo"
          ? `${member.name} - Profile Photo`
          : uploadType === "nidPic"
          ? `${member.name} - NID / ID`
          : req.body.title || req.file.originalname;

      const uploaded = await fileStorage.uploadBufferToGridFS({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        contentType: req.file.mimetype,
        memberId: member._id,
        memberName: member.name,
        memberPhone: member.phone,
        category: uploadType,
        title,
      });

      const fileUrl = uploaded.fileUrl;
      let oldFileUrl = "";

      if (uploadType === "photo") {
        oldFileUrl = member.photo || "";
        member.photo = fileUrl;
      } else if (uploadType === "nidPic") {
        oldFileUrl = member.nidPic || "";
        member.nidPic = fileUrl;
      } else {
        member.documents.push({
          title,
          fileUrl,
          uploadedAt: new Date(),
        });
      }

      await member.save();

      if (oldFileUrl) {
        fileStorage.deleteFileByUrl(oldFileUrl).catch(console.error);
      }

      res.json({ success: true, member, fileUrl, fileId: uploaded.fileId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Delete uploaded document (also removes file from MongoDB GridFS)
router.delete("/members/:id/document/:docId", async (req, res) => {
  try {
    const member = await Member.findById(req.params.id);
    if (!member) return res.status(404).json({ error: "Member not found" });

    const docToDelete = member.documents.find(
      (doc) => doc._id.toString() === req.params.docId
    );
    member.documents = member.documents.filter(
      (doc) => doc._id.toString() !== req.params.docId
    );
    await member.save();

    if (docToDelete && docToDelete.fileUrl) {
      await fileStorage.deleteFileByUrl(docToDelete.fileUrl).catch(console.error);
    }

    res.json({ success: true, member });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/members/:id", async (req, res) => {
  try {
    const member = await Member.findById(req.params.id).lean();
    if (member) {
      const urlsToDelete = [
        member.photo,
        member.nidPic,
        ...(Array.isArray(member.documents) ? member.documents.map((d) => d.fileUrl) : []),
      ].filter(Boolean);
      await Promise.all(
        urlsToDelete.map((url) => fileStorage.deleteFileByUrl(url).catch(console.error))
      );
    }

    await Member.findByIdAndDelete(req.params.id);
    await Deposit.deleteMany({ memberId: req.params.id });
    await Expense.deleteMany({ memberId: req.params.id });
    await Meal.deleteMany({ memberId: req.params.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Login API
router.post("/login", async (req, res) => {
  const { password, phone } = req.body;
  
  if (phone === "admin") {
    if (password === "1234") {
      // Admin pin from env later
      return res.json({ success: true, user: { role: "admin" } });
    }
    return res.status(401).json({ error: "Invalid admin pin" });
  } else {
    try {
      const member = await Member.findOne({ phone: phone });
      if (member && member.pin === password) {
        return res.json({
          success: true,
          user: {
            role: "member",
            memberId: member._id,
            name: member.name,
            phone: member.phone,
            room: member.room,
            photo: member.photo || "",
            activeMonths: member.activeMonths || [],
          },
        });
      }
      return res.status(401).json({ error: "Invalid credentials" });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
});

// ----- Deposits API -----
router.get("/deposits", async (req, res) => {
  try {
    res.json(await Deposit.find());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/deposits", async (req, res) => {
  try {
    const newDeposit = new Deposit(req.body);
    await newDeposit.save();
    res.json(newDeposit);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/deposits/:id", async (req, res) => {
  try {
    await Deposit.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Expenses API -----
router.get("/expenses", async (req, res) => {
  try {
    res.json(await Expense.find());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/expenses", async (req, res) => {
  try {
    const newExpense = new Expense(req.body);
    await newExpense.save();
    res.json(newExpense);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/expenses/:id", async (req, res) => {
  try {
    await Expense.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Meals API -----
router.get("/meals", async (req, res) => {
  try {
    res.json(await Meal.find());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/meals", async (req, res) => {
  try {
    const mealData = req.body;
    const mealsArray = Array.isArray(mealData) ? mealData : [mealData];

    if (mealsArray.length === 0) return res.json({ success: true });

    for (const m of mealsArray) {
      if (!m.memberId || !m.date) continue;
      const sokal = Math.round(Number(m.sokal)) || 0;
      const rat = Math.round(Number(m.rat)) || 0;
      const count = sokal + rat;

      await Meal.findOneAndUpdate(
        { memberId: m.memberId, date: m.date },
        {
          memberId: m.memberId,
          date: m.date,
          sokal: sokal,
          rat: rat,
          count: count,
        },
        { upsert: true, returnDocument: "after" }
      );
    }

    // Auto-update rolling backup in background (local filesystem mode only)
    if (!IS_VERCEL) {
      backupService.backupLast12Months().catch(console.error);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/meals/:id", async (req, res) => {
  try {
    await Meal.findByIdAndDelete(req.params.id);
    if (!IS_VERCEL) {
      backupService.backupLast12Months().catch(console.error);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Backup API (Last 12 Months) -----
router.get("/backups", async (req, res) => {
  try {
    const list = IS_VERCEL
      ? await backupService.listBackupsFromDB()
      : backupService.listBackups();
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/backups/create", async (req, res) => {
  try {
    if (IS_VERCEL) {
      const months = backupService.getLast12Months();
      const list = await backupService.listBackupsFromDB();
      return res.json({ success: true, backedUpMonths: months, backups: list });
    }

    const months = await backupService.backupLast12Months();
    const list = backupService.listBackups();
    res.json({ success: true, backedUpMonths: months, backups: list });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/backups/data/:month", async (req, res) => {
  try {
    if (IS_VERCEL) {
      const data = await backupService.buildMonthBackupData(req.params.month);
      return res.json(data);
    }

    // Generate fresh backup to ensure 100% sync with live database
    try {
      await backupService.generateMonthBackup(req.params.month);
    } catch (genErr) {
      console.warn("Live backup refresh error (falling back to existing):", genErr.message);
    }

    const data =
      backupService.getBackupData(req.params.month) ||
      (await backupService.buildMonthBackupData(req.params.month));
    if (!data) {
      return res.status(404).json({ error: "Backup data not found for this month" });
    }
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Settings API -----
router.get("/settings/:key", async (req, res) => {
  try {
    const setting = await Setting.findOne({ key: req.params.key });
    res.json({
      key: req.params.key,
      value: setting ? setting.value : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/settings/:key", async (req, res) => {
  try {
    const { value } = req.body;
    const setting = await Setting.findOneAndUpdate(
      { key: req.params.key },
      { value, updatedAt: new Date() },
      { upsert: true, returnDocument: "after" }
    );
    res.json({ success: true, setting });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
