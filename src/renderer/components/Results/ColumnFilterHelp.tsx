import { FilterSyntaxExample } from './CollectionViewParts.js';
import { s } from './collection-view-styles.js';

/** Quick reference for the column header filter language. */
export function ColumnFilterHelp({
  examplesOpen,
  onToggleExamples,
}: {
  examplesOpen: boolean;
  onToggleExamples: () => void;
}) {
  return (
    <div style={s.filterHelp} role="note">
      <div style={s.filterHelpHeader}>
        <strong style={{ color: 'var(--color-text)' }}>Column filter syntax</strong>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          style={s.secondaryButton}
          aria-expanded={examplesOpen}
          onClick={onToggleExamples}
        >
          {examplesOpen ? 'Fewer examples' : 'More examples'}
        </button>
      </div>
      <div style={s.filterHelpQuick}>
        <strong>Quick:</strong>{' '}
        exact text · <code>{'""'}</code> empty string · <code>*text*</code> · <code>&lt;&gt; 10</code> · <code>100..200</code> ·{' '}
        <code>has *Com*</code> · <code>!has *Com*</code> · <code>len = 3</code> ·{' '}
        <code>AND</code> / <code>OR</code>
        <br />
        <strong>Nested:</strong>{' '}
        object <code>{'{field}: value'}</code> · array object <code>{'[{field}]: value'}</code> ·{' '}
        repeat selectors for deeper paths.
      </div>
      {examplesOpen && (
        <div style={s.filterHelpGrid} data-testid="column-filter-examples">
          <FilterSyntaxExample
            title="Empty string"
            path="status"
            source={'""'}
          />
          <FilterSyntaxExample
            title="Nested empty string"
            path="profile.nickname"
            source={'{nickname}: ""'}
          />
          <FilterSyntaxExample
            title="Empty string inside an array"
            path="tags[]"
            source={'has ""'}
          />
          <FilterSyntaxExample
            title="Nested object field"
            path="location.address.street1"
            source="{address}{street1}: *Monte Vista*"
          />
          <FilterSyntaxExample
            title="Value inside a scalar array"
            path="location.geo.coordinates[]"
            source="{geo}{coordinates}: has -121.96328"
          />
          <FilterSyntaxExample
            title="Exact scalar array"
            path="location.geo.coordinates"
            source="{geo}{coordinates}: [-121.96328, 38.367649]"
          />
          <FilterSyntaxExample
            title="Array of objects"
            path="products[].name"
            source="[{name}]: *Com*"
          />
          <FilterSyntaxExample
            title="Nested arrays of objects"
            path="orders[].items[].sku"
            source="[{items}][{sku}]: A-42"
          />
          <FilterSyntaxExample
            title="Object then array of objects"
            path="container.items[].price"
            source="{items}[{price}]: 100..200"
          />
          <FilterSyntaxExample
            title="Same array element"
            path="products[].name + products[].price"
            source="[{name}]: *Com* AND [{price}]: < 200"
          />
          <FilterSyntaxExample
            title="Nested array length and membership"
            path="orders[].items[].tags"
            source="[{items}][{tags}]: len >= 2 AND has *wifi*"
          />
        </div>
      )}
    </div>
  );
}
