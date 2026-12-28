import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadYaml } from './helpers/release.js';

describe('PR quality workflow', () => {
  const workflowPath = path.resolve(process.cwd(), '.github', 'workflows', 'quality.yml');
  const workflow = readFileSync(workflowPath, 'utf8');
  const packageJson = JSON.parse(readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  const parsed = loadYaml(workflow) as { jobs: Record<string, unknown> };

  it('runs static, area unit, and area integration checks', () => {
    expect(Object.keys(parsed.jobs)).toEqual(['static', 'unit', 'integration', 'rust', 'e2e']);
    expect(workflow).toContain('pull_request:');
    expect(workflow).toContain("- main");
    expect(workflow).toContain('npm run typecheck');
    expect(workflow).toContain('npm run lint');
    expect(workflow).toContain('area: [main, runtime, renderer, analysis, shared, release, sql]');
    expect(workflow).toContain('npm run test:unit:${{ matrix.area }}');
    expect(packageJson.scripts['test:unit']).toContain('npm run extract:types --silent');
    expect(packageJson.scripts['test:unit:analysis']).toContain('npm run extract:types --silent');
    expect(workflow).toContain('area: [engine, collections, data, admin]');
    expect(workflow).toContain('npm run test:integ:${{ matrix.area }}');
    expect(workflow.match(/~\/\.cache\/mongodb-binaries/gu)).toHaveLength(2);
  });

  it('checks the Rust backend once and fans out six E2E areas against it', () => {
    expect(workflow).toContain('cargo clippy --all-targets -- -D warnings');
    expect(workflow).toContain('run: cargo test');
    expect(workflow).toContain('npm run test:integ:tauri');
    expect(workflow).toContain('actions/upload-artifact@v4');
    expect(workflow).toContain('compression-level: 0');
    expect(workflow).toContain('needs: rust');
    expect(workflow).toContain('area: [app, connections, query, collections, workflows, updates]');
    expect(workflow).toContain('MONGOG_E2E_TARGET: tauri');
    expect(workflow).toContain('npm run test:e2e:${{ matrix.area }}');
    expect(workflow).toContain('if: failure()');
    expect(workflow).not.toContain('npm run package --');
    expect(workflow).not.toContain('retry');
  });
});
