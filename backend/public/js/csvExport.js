function csvCell(value) {
    let text = String(value ?? '').trim().replace(/\r\n?|\n/g, ' ');
    if (/^[=+@\-＝＋＠－]/u.test(text) && !/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) {
        text = "'" + text;
    }
    return '"' + text.replace(/"/g, '""') + '"';
}

window.csvCell = csvCell;

window.exportTableToCSV = function(tbodyId, filename) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    const rows = Array.from(tbody.querySelectorAll('tr'));

    let csvContent = "\uFEFF"; // BOM
    const table = tbody.closest('table');
    if (table) {
        const headers = Array.from(table.querySelectorAll('th')).map(th => csvCell(th.textContent));
        csvContent += headers.join(",") + "\r\n";
    }

    rows.forEach(row => {
        const cols = Array.from(row.querySelectorAll('td')).map(td =>
            // A long title is cut short on screen only.
            csvCell(td.querySelector('select')?.selectedOptions[0]?.textContent ?? td.querySelector('.row-open.cut')?.ariaLabel ?? td.textContent));
        csvContent += cols.join(",") + "\r\n";
    });

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
};

window.exportAnalyticsSummary = function() {
    let csvContent = "\uFEFF";
    csvContent += "--- SYSTEM ANALYTICS SUMMARY ---\r\n";
    csvContent += "Metric,Value\r\n";

    const tryGet = (id) => { const el = document.getElementById(id); return el ? el.innerText.replace(/\n/g, ' ') : '0'; };

    csvContent += `"Total Papers",${csvCell(tryGet('stat-papers'))}\r\n`;
    csvContent += `"Total Reviewers",${csvCell(tryGet('stat-reviewers'))}\r\n`;
    csvContent += `"Completed Reviews",${csvCell(tryGet('stat-reviews'))}\r\n`;
    csvContent += `"Expertise Mismatches",${csvCell(tryGet('stat-mismatches'))}\r\n\r\n`;

    csvContent += "--- AWARDS & HIGHLIGHTS NOMINEES ---\r\n";
    csvContent += "TOP REVIEWERS\r\n";

    const revRows = document.querySelectorAll('#top-reviewers-body tr');
    revRows.forEach(row => {
        const cols = Array.from(row.querySelectorAll('td')).map(td => csvCell(td.textContent));
        csvContent += cols.join(",") + "\r\n";
    });

    csvContent += "\r\nBEST PAPERS\r\n";
    const papRows = document.querySelectorAll('#top-papers-body tr');
    papRows.forEach(row => {
        const cols = Array.from(row.querySelectorAll('td')).map(td => csvCell(td.textContent));
        csvContent += cols.join(",") + "\r\n";
    });

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", "system_analytics_summary.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
};
