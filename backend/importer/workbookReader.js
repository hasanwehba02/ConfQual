const ExcelJS = require("exceljs");
const path = require("path");
const { readBoundedWorkbook } = require('./workbookLimits');
const { ImportFormatError } = require('../utils/appError');

const { AsyncLocalStorage } = require("async_hooks");
const als = new AsyncLocalStorage();

async function readWorkbook() {
    const store = als.getStore();
    if (store && store.workbook) {
        return store.workbook;
    }

    const workbook = new ExcelJS.Workbook();
    
    let filePath = store?.filePath;
    if (!filePath) {
        filePath = path.join(
            __dirname,
            "..",
            "..",
            "excel",
            "easychair-gran.xlsx"
        );
    }

    try {
        const data = await readBoundedWorkbook(filePath);
        await workbook.xlsx.load(data, { ignoreNodes: ['dataValidations'] });
    } catch (error) {
        if (error instanceof ImportFormatError) throw error;
        throw new ImportFormatError('Could not read this workbook. Save it as an XLSX file and try again.');
    }

    console.log('Workbook loaded successfully');

    if (store) {
        store.workbook = workbook;
    }

    return workbook;
}

function runWithFileContext(filePath, callback, workbook = null) {
    return als.run({ filePath, workbook }, callback);
}

module.exports = { readWorkbook, runWithFileContext };
