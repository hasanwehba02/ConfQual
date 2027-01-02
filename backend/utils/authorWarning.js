// What the import report says about the Authors sheet. Anything else, or no report, is unknown.
function authorSheetState(summary) {
    if (summary === null) return 'missing';
    return summary?.rows <= summary?.skipped?.blankRow ? 'empty' : undefined;
}

// The one text for papers imported without authors, or null if every paper has one.
function authorWarning({ papers, total, sheet }) {
    if (!papers) return null;
    const count = papers === 1 ? '1 paper' : `${papers} papers`;
    const cause = { missing: ', because the workbook had no Authors sheet', empty: ', because the Authors sheet was empty' }[sheet] ?? '';
    return (papers < total
        ? `${papers} of ${total} papers in this import ${papers === 1 ? 'has' : 'have'} no authors listed, so author conflicts could not be checked for ${papers === 1 ? 'it' : 'them'}.`
        : `This import has no author list${cause}, so author conflicts could not be checked for ${count}.`) +
        ' Export your conference again with the Authors sheet and import that file, after deleting this edition if it is already imported, or check conflicts yourself before assigning reviewers.';
}

module.exports = { authorSheetState, authorWarning };
