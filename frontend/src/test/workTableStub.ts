// A WorkTable stand-in for specs that assert on rendered cells. It follows the column contract
// ({ prop, label, template|slot }): a column with a slot name renders the caller's slot with the
// row as `{ row }`, the others print `row[prop]` (a dotted `prop` reads a nested path).
export const workTableStub = {
  name: 'WorkTable',
  props: ['data', 'columns'],
  template: `
    <table>
      <thead>
        <tr><th v-for="c in columns" :key="c.prop">{{ c.label }}</th></tr>
      </thead>
      <tbody>
        <tr v-for="(row, i) in data" :key="i">
          <td v-for="c in columns" :key="c.prop">
            <slot v-if="c.template || c.slot" :name="c.template || c.slot" :row="row" />
            <template v-else>{{ c.prop.split('.').reduce((o, k) => o?.[k], row) }}</template>
          </td>
        </tr>
      </tbody>
    </table>
  `,
}
