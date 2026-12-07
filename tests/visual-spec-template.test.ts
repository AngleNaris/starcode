import { describe, expect, it } from 'vitest';
import {
  assertManPlanPath,
  compileManDeliveryPlan,
  parseManPlanDocument,
  replaceManDeliveryRecord,
} from '../src/context/man-delivery-plan.js';

const MINIMAL_DELIVERY_PLAN_TEMPLATE = `# 模块计划：media-review

<!-- mancode:plan-baseline:start -->
## 目标与范围

- 用户目标与切片：提交并复查审片意见
- 交付等级：真实可用

## 验收与证据设计

- VIS-1：实际查看运行截图并记录差异
- FLOW-1：实际走完核心用户旅程
- DATA-1：真实读写并在重启后复读验证
- ENG-1：运行构建、类型检查与相关测试
<!-- mancode:plan-baseline:end -->

<!-- mancode:delivery-record:start -->
尚未实现或验证。本区将由 mancode 交付流程回写。
<!-- mancode:delivery-record:end -->

## 人工设计记录（运行时交付区之外）

- 记录类型（逻辑决定／沿用依据／方向探索／真实批准／资产生成／变更）：沿用既有设计系统
- 批准人：待实际确认后记录
`;

describe('delivery plan template contract (self-contained)', () => {
  it('binds a docs plan and preserves external appendix records when delivery evidence is replaced', () => {
    const source = {
      version: 1 as const,
      path: 'docs/media-review.md',
      baseHead: null,
    };
    assertManPlanPath(source.path);
    const original = parseManPlanDocument(MINIMAL_DELIVERY_PLAN_TEMPLATE);
    const appendix = MINIMAL_DELIVERY_PLAN_TEMPLATE.slice(original.recordEnd);
    const compiled = compileManDeliveryPlan(
      source,
      MINIMAL_DELIVERY_PLAN_TEMPLATE,
    );
    const updated = replaceManDeliveryRecord(
      MINIMAL_DELIVERY_PLAN_TEMPLATE,
      'FLOW-1: pending verification.',
    );
    const parsed = parseManPlanDocument(updated);

    expect(parsed.record).toBe('FLOW-1: pending verification.');
    expect(parsed.baseline).toBe(original.baseline);
    expect(updated.slice(parsed.recordEnd)).toBe(appendix);
    expect(compileManDeliveryPlan(source, updated)).toBe(compiled);
    expect(appendix).toContain(
      '逻辑决定／沿用依据／方向探索／真实批准／资产生成／变更',
    );
    expect(original.record).not.toContain('批准人');
  });
});
