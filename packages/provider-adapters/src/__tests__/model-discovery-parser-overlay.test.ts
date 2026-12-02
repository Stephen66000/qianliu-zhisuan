import { describe, expect, it } from "vitest";
import { parseOfficialDocuments } from "../model-discovery-parser.js";

const checkedAt = new Date("2026-11-24T00:00:00Z");
function parse(text: string) {
  return parseOfficialDocuments("zhipu", {
    url: "https://docs.bigmodel.cn/fixture", text,
    contentHash: "fixture", etag: null, lastModified: null,
  }, [], "zhipu-docs-v1", checkedAt);
}

describe("deployed model catalog parser overlay", () => {
  it("ignores hidden template model IDs while retaining visible models", () => {
    const models = parse('<template data-kind="catalog">model glm-99.1</template>\nModel ID: `glm-5.3`');
    expect(models.map((model) => model.id)).toEqual(["glm-5.3"]);
  });

  it("does not advertise models appearing only in Markdown link destinations", () => {
    const models = parse('Model ID: [glm-5.3](https://docs.bigmodel.cn/models/glm-99.2)');
    expect(models.map((model) => model.id)).toEqual(["glm-5.3"]);
  });

  it("rejects documents containing only hidden or destination model IDs", () => {
    expect(() => parse('<template>Model ID: glm-99.1</template>\n[Docs](https://docs.bigmodel.cn/models/glm-99.2)'))
      .toThrow("官方页面未识别出当前解析器支持的模型 ID");
  });

  it("still rejects visible preview models instead of silently advertising them", () => {
    expect(() => parse('Model ID: `glm-5.3` preview'))
      .toThrow("官方页面中的模型 ID 语境不明确或来源冲突");
  });
});
