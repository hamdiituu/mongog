# Viewing results

The Documents view and Query/SQL results share `Results/DocumentsTable.tsx`.
Everything below works on the loaded page and never runs the query again.

- **Table, Tree, JSON** switch the view of the page. Tree and JSON
  (`PageInspector.tsx`, pure parts in `page-tree.ts`) are virtualized and have a
  search limited to this page. Shortened documents are marked and can be loaded
  in full through the existing page handle.
- **Right-click a cell** to copy its value, BSON, field name, path, field and
  value, or document. `Cmd/Ctrl+C` copies the focused cell. Copies always use
  the complete value.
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
