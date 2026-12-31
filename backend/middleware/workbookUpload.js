const multer = require("multer");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ValidationError } = require("../utils/appError");
const { limits } = require('../importer/workbookLimits');
const { combineCsvFiles } = require('../importer/csvWorkbook');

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

const isCsv = file => path.extname(file.originalname || '').toLowerCase() === '.csv';

const upload = multer({
    // Recreated if a system cleanup or a later start removed it while this one was idle.
    storage: multer.diskStorage({
        destination: (_req, _file, callback) => fs.mkdir(uploadDirectory, { recursive: true, mode: 0o700 },
            error => callback(error, uploadDirectory))
    }),
    limits: { fileSize: limits.fileBytes, files: 12, fields: 5, fieldSize: 8192 },
    fileFilter(req, file, callback) {
        // Stops an oversized upload of several files before it fills the disk. The fields and part headings are small.
        if (Number(req.headers['content-length']) > limits.fileBytes + 65536) {
            return callback(new ValidationError(isCsv(file)
                ? 'The CSV files are too large. Together they can have up to 25 MB.' : 'Invalid or oversized upload'));
        }
        if (isCsv(file)) return callback(null, true);
        const extension = path.extname(file.originalname || '').toLowerCase();
        const allowedMimeTypes = new Set([
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'application/vnd.ms-excel'
        ]);
        if (extension !== '.xlsx' || !allowedMimeTypes.has(file.mimetype)) {
            return callback(new ValidationError('Only .xlsx and .csv conference files are accepted'));
        }
        callback(null, true);
    }
});

const receive = upload.array('excelFile', 12);

// Leaves one file in req.file: the workbook, or all CSV files combined.
module.exports = (req, res, next) => receive(req, res, async error => {
    if (error) return next(error);
    const files = req.files ?? [];
    delete req.files;
    try {
        if (files.length && files.every(isCsv)) req.file = await combineCsvFiles(files);
        else if (files.length > 1) throw new ValidationError('Choose one .xlsx workbook, or only .csv files.');
        else [req.file] = files;
    } catch (failure) {
        error = failure;
    }
    // Everything except the file handed on is private data that nobody will remove later.
    await Promise.all(files.filter(file => file !== req.file).map(file => fs.promises.rm(file.path, { force: true })))
        .catch(() => console.error('Temporary upload cleanup failed'));
    next(error);
});
