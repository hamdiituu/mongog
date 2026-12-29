# Viewing results

The Documents view and Query/SQL results share `Results/DocumentsTable.tsx`.
Viewing and copying use the loaded page.

- **Table, Tree, JSON** switch the view of the page. Tree and JSON
  (`PageInspector.tsx`, pure parts in `page-tree.ts`) are virtualized and have a
  search limited to this page. Shortened documents are marked and can be loaded
  in full through the existing page handle.
- **Right-click a cell** to copy its value, BSON, field name, path, field and
  value, or document. `Cmd/Ctrl+C` copies the ticked documents, or the
  focused cell when none is ticked. Copies always use the complete value.
- **Pin column** in the header menu keeps a column in view while the others
  scroll.
- **Open array as table** in the cell or header menu lists the elements of one
  array, or of that array in every document on the page, as rows. **Back**
  returns. These rows are read only.
- **Copy selected** writes the ticked rows as canonical JSON, CSV or tab
  separated text, with the visible columns in their order. Formula-like text is
  guarded as in file exports.
- **Right-click a header** or use **Columns** to hide, fit and reset columns, or
  to expand an embedded object into columns. `address.city` is a path;
  a field whose name contains a dot is shown as `["address.city"]`. The layout
  lasts as long as the tab is open.

In the Documents view a cell can also filter by, exclude, or compare with its
value. The condition is added to the applied filter with `$and` and keeps its
BSON type. **More > Open as Query** writes the applied filter, projection, sort
and page size as an editable query.

## Editing cells

In the Documents view, double-click a cell or press Enter or F2 on it. The
arrow keys move between cells. The editor keeps the BSON type of the value until
another type is chosen. The cell menu can also set null, add, rename and remove
a field, open the bulk editor for the ticked rows and duplicate a document.

A write happens only if the document still equals the one that was loaded, so a
change made elsewhere in the meantime is never overwritten. The rules are in
`cell-edit.ts` and the writes in `useCellEditing.ts`. `_id`, elements inside
arrays and names with a dot or a leading `$` cannot be edited in a cell. Use the
document editor for them.

## Pinned results

**Pin** on a query result keeps it, with its statement, when the script runs
again. Up to ten earlier results stay until they are unpinned, the connection of
the tab changes or the tab closes. The cursor of an earlier run is closed, so only
the page that was loaded remains.

## Paste documents

Tick rows in the Documents table and press `Ctrl+C` (`Cmd+C` on macOS) to copy
them as canonical Extended JSON. Selected text takes precedence. Focus another
collection’s table, even an empty one, and press `Ctrl+V` (`Cmd+V`) or choose
**Paste documents…**. Paste accepts one document, an array, or one document per
line in Extended JSON or MongoG shell syntax. Each paste is limited to 500
documents and 8 MiB for both clipboard text and canonical Extended JSON.

Check the connection, database, collection and count before confirming.
For an existing or repeated `_id`, **Skip them** is the default. **Insert copies
with a new _id** retries only those conflicts with fresh ObjectIds. Existing
documents stay unchanged. The table refreshes with its current filters and
reports inserted, skipped and failed counts plus the first error. Successful
inserts remain if another document fails.
