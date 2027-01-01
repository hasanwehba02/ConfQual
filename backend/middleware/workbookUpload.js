const multer = require("multer");
const os = require("os");
const path = require("path");
const { ValidationError } = require("../utils/appError");
const { limits } = require('../importer/workbookLimits');

const upload = multer({
    dest: os.tmpdir(),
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
