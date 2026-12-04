import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { $Enums, Prisma } from '@prisma/client';

// The reference document of the database must name everything the schema has: a model, column or enum
// value added without its documentation fails here. What the document says about each item is reviewed by
// people; this spec only checks that nothing is missing. The runtime DMMF of Prisma 7 lists no enums, so
// they are read from $Enums.

const root = resolve(__dirname, '../..');
const document = readFileSync(resolve(root, 'docs/DATA-MODEL.md'), 'utf8');

// The text of a `### ` section of a document, up to the next section
function section(text: string, heading: string): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`### ${heading}`));

  if (start === -1) return undefined;

  const end = lines.findIndex((line, index) => index > start && /^#{2,3} /.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('docs/DATA-MODEL.md', () => {
  it.each(Prisma.dmmf.datamodel.models.map((model) => [model.name, model]))(
    'should describe the model %s, its table and every column',
    (name, model) => {
      const table = model.dbName ?? model.name;
      const text = section(document, `\`${name}\` (\`${table}\`)`);

      expect(text, `section "### \`${name}\` (\`${table}\`)"`).toBeDefined();

      const missing = model.fields
        .filter((field) => field.kind === 'scalar' || field.kind === 'enum')
        .filter((field) => !text!.includes(`| \`${field.name}\` | \`${field.dbName ?? field.name}\` |`))
        .map((field) => field.name);

      expect(missing, `columns of ${name} without a row`).toEqual([]);
    }
  );

  it('should describe every enum and every value', () => {
    const enums = Object.entries($Enums);
    const missing = enums.flatMap(([name, values]) => {
      const row = document.split('\n').find((line) => line.startsWith(`| \`${name}\` |`));

      if (!row) return [name];

      return Object.keys(values).filter((value) => !row.includes(`\`${value}\``)).map((value) => `${name}.${value}`);
    });

    expect(enums.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});
