const multer = require("multer");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ValidationError } = require("../utils/appError");
const { limits } = require('../importer/workbookLimits');

// Uploads are private, so they get a directory only this account can read. A killed
// process cannot remove its own, so the next start removes any that are a day old.
const prefix = 'confqual-uploads-';
for (const name of fs.readdirSync(os.tmpdir()).filter(entry => entry.startsWith(prefix))) {
    const directory = path.join(os.tmpdir(), name);
    try {
        if (Date.now() - fs.lstatSync(directory).mtimeMs > 24 * 60 * 60 * 1000) fs.rmSync(directory, { recursive: true });
    } catch {
        // Another account or process owns it.
    }
}
const uploadDirectory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
process.on('exit', () => fs.rmSync(uploadDirectory, { recursive: true, force: true }));

const upload = multer({
    // Recreated if a system cleanup or a later start removed it while this one was idle.
    storage: multer.diskStorage({
        destination: (_req, _file, callback) => fs.mkdir(uploadDirectory, { recursive: true, mode: 0o700 },
            error => callback(error, uploadDirectory))
    }),
    limits: { fileSize: limits.fileBytes, files: 1, fields: 5, fieldSize: 8192 },
    fileFilter(_req, file, callback) {
        const extension = path.extname(file.originalname || '').toLowerCase();
        const allowedMimeTypes = new Set([
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'application/vnd.ms-excel'
        ]);
        if (extension !== '.xlsx' || !allowedMimeTypes.has(file.mimetype)) {
            return callback(new ValidationError('Only .xlsx conference files are accepted'));
        }
        callback(null, true);
    }
});

module.exports = upload.single('excelFile');
