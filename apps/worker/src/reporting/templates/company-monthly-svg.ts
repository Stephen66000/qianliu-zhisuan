import { companyReportFrame } from "./company-report-frame.js";
import { escapeXml } from "../format-utils.js";
import { QIANLIU_LOGO_DATA_URI } from "./logo-base64.js";
import type { CompanyWeeklyReportData } from "./company-weekly-svg.js";

function fitWeeklyColumn(value: string, maxCharacters: number): string {
  const characters = Array.from(value);
  return characters.length <= maxCharacters ? value : characters.slice(0, maxCharacters - 1).join("") + "…";
}

/** Shared six-KPI layout for team usage reports. */
export function generateCompanyUsageSvg(data: CompanyWeeklyReportData): string {
  const monthly = Boolean(data.reportMonth);
  if (monthly && !data.monthTokenUsageRate) throw new Error("MONTHLY_USAGE_RATE_REQUIRED");
  const usageRate = data.monthTokenUsageRate ?? "待核";
  const showQuota = monthly || data.showWeeklyQuota !== false;
  const cardWidth = 540;
  const SAFE_MARGIN_Y = 56;

  const topSafe = SAFE_MARGIN_Y;
  const totalEmpCount = data.totalEmployees ?? data.topUsers.length;

  // 测量 4 大主区块的固有高度：
  // Block 1: 顶栏组合（标题 20px + 间距 40px + 2 行大数字 46px + 行距 26px + 46px）= 178px
  const hBlock1 = showQuota ? 178 : 106;
  // Block 2: 全员使用量表格（区块标题 20px + 表头 16px + 用户数据行）
  const userRowStep = 24;
  const userRowCount = Math.min(data.topUsers.length, 7);
  const hBlock2 = 36 + userRowCount * userRowStep;
  // Block 3: 使用模型表格（区块标题 20px + 表头 16px + 模型数据行）
  const modelRowStep = 24;
  const modelRowCount = Math.min(data.topModels.length, 3);
  const hBlock3 = 36 + modelRowCount * modelRowStep;
  // Block 4: 品牌底栏（38px）
  const hBlock4 = 38;

  const totalContentHeight = hBlock1 + hBlock2 + hBlock3 + hBlock4;
  const frame = companyReportFrame(totalContentHeight);
  const bottomSafe = frame.layoutHeight - SAFE_MARGIN_Y;
  const remainingSpace = (bottomSafe - topSafe) - totalContentHeight;
  const majorGap = Math.max(26, remainingSpace / 3);
  const sectionGap = majorGap * 1.5;
  const cardHeight = Math.ceil(frame.height + 2 * (sectionGap - majorGap) * frame.scale);
  // SVG logical units are scaled 2x and by the existing content enlargement.
  const rowFont = (size: number) => size - 2 / (2 * frame.scale);

  // 1. Block 1: 顶栏组合
  const b1Top = topSafe;
  const headerY = b1Top + 20;
  const kpiTopY = headerY + 40; // 与标题拉开舒适开间
  const kpiRowStep = showQuota ? 72 : 0;

  // 分割线 1
  const div1Y = b1Top + hBlock1 + sectionGap / 2;

  // 2. Block 2: 全员使用量表格
  const b2Top = b1Top + hBlock1 + sectionGap;
  const table1TitleY = b2Top + 14;
  const table1HeaderY = table1TitleY + 20;
  const userRowStartY = table1HeaderY + 22;

  // 分割线 2
  const div2Y = b2Top + hBlock2 + sectionGap / 2;

  // 3. Block 3: 使用模型表格
  const b3Top = b2Top + hBlock2 + sectionGap;
  const table2TitleY = b3Top + 14;
  const table2HeaderY = table2TitleY + 20;
  const modelRowStartY = table2HeaderY + 22;

  // 分割线 3
  const div3Y = b3Top + hBlock3 + majorGap / 2;

  // 4. Block 4: 品牌底栏
  const b4Top = b3Top + hBlock3 + majorGap;
  const brandTitleY = b4Top + 16;
  const brandSubY = brandTitleY + 18;
  const logoTopY = brandSubY - 38;

  // 渲染全员使用量数据行
  const userRowsSvg = data.topUsers.slice(0, 7).map((u, i) => {
    const y = userRowStartY + i * userRowStep;

    let rankBadgeSvg = "";
    if (u.rank === 1) {
      rankBadgeSvg = `
        <circle cx="96" cy="${y - 4}" r="7.5" fill="#FEF3C7" />
        <text x="96" y="${y}" font-size="${rowFont(9.5)}" font-weight="700" fill="#D97706" text-anchor="middle">1</text>
      `;
    } else if (u.rank === 2) {
      rankBadgeSvg = `
        <circle cx="96" cy="${y - 4}" r="7.5" fill="#E2E8F0" />
        <text x="96" y="${y}" font-size="${rowFont(9.5)}" font-weight="700" fill="#64748B" text-anchor="middle">2</text>
      `;
    } else if (u.rank === 3) {
      rankBadgeSvg = `
        <circle cx="96" cy="${y - 4}" r="7.5" fill="#FFEDD5" />
        <text x="96" y="${y}" font-size="${rowFont(9.5)}" font-weight="700" fill="#EA580C" text-anchor="middle">3</text>
      `;
    } else {
      rankBadgeSvg = `
        <text x="96" y="${y}" font-size="${rowFont(10)}" font-weight="500" fill="#94A3B8" text-anchor="middle">${u.rank}</text>
      `;
    }

    const reqClean = u.requests.replace(/\s*次$/, "");
    const tokensClean = u.tokens.replace(/\s*万$/, "").replace(/\s*亿$/, "");
    const tokensUnit = u.tokens.includes("亿") ? "亿" : "万";
    const dailyClean = u.dailyTokens.replace(/\s*万\s*\/天$/, "").replace(/\s*亿\s*\/天$/, "");
    const dailyUnit = u.dailyTokens.includes("亿") ? "亿 /天" : "万 /天";
    const name = monthly ? u.name : fitWeeklyColumn(u.name, 4);
    const department = monthly ? u.department : fitWeeklyColumn(u.department, 6);

    return `
      <!-- Row ${i + 1}: ${escapeXml(u.name)} -->
      ${rankBadgeSvg}
      <text x="112" y="${y}" font-size="${rowFont(10.5)}" font-weight="700" fill="#172033">${escapeXml(name)}</text>
      <text x="160" y="${y}" font-size="${rowFont(9.5)}" font-weight="500" fill="#7D8FA4">${escapeXml(department || "-")}</text>
      <text x="264" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(reqClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">次</tspan></text>
      <text x="330" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(tokensClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">${tokensUnit}</tspan></text>
      <text x="405" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(dailyClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">${dailyUnit}</tspan></text>
      <text x="453" y="${y}" font-size="${rowFont(10)}" font-weight="500" fill="#7D8FA4" text-anchor="end">${escapeXml(u.share)}</text>
    `;
  }).join("\n");

  // 渲染使用模型数据行
  const modelRowsSvg = data.topModels.slice(0, 3).map((m, i) => {
    const y = modelRowStartY + i * modelRowStep;
    const mTokensClean = m.tokens.replace(/\s*万$/, "").replace(/\s*亿$/, "");
    const mTokensUnit = m.tokens.includes("亿") ? "亿" : "万";
    const mDailyClean = m.dailyTokens.replace(/\s*万\s*\/天$/, "").replace(/\s*亿\s*\/天$/, "");
    const mDailyUnit = m.dailyTokens.includes("亿") ? "亿 /天" : "万 /天";
    const mReqClean = m.requests.replace(/\s*次$/, "");

    return `
      <!-- Model Row ${i + 1}: ${escapeXml(m.model)} -->
      <text x="87" y="${y}" font-size="${rowFont(10.5)}" font-weight="700" fill="#172033">${escapeXml(m.model)}</text>
      <text x="220" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(mTokensClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">${mTokensUnit}</tspan></text>
      <text x="306" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(mDailyClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">${mDailyUnit}</tspan></text>
      <text x="390" y="${y}" font-size="${rowFont(10.5)}" font-weight="600" fill="#172033" text-anchor="end">${escapeXml(mReqClean)} <tspan font-size="${rowFont(9)}" font-weight="500" fill="#7D8FA4">次</tspan></text>
      <text x="453" y="${y}" font-size="${rowFont(10)}" font-weight="500" fill="#7D8FA4" text-anchor="end">${escapeXml(m.share)}</text>
    `;
  }).join("\n");

  const totalReqClean = data.totalRequests.replace(/\s*(万|次)$/, "");
  const totalTokensClean = data.totalTokens.replace(/\s*万$/, "").replace(/\s*亿$/, "");
  const totalTokensUnit = data.totalTokens.includes("亿") ? "亿" : "万";
  const dailyTokensClean = data.dailyAvgTokens.replace(/\s*万\s*\/天$/, "").replace(/\s*亿\s*\/天$/, "");
  const dailyTokensUnit = data.dailyAvgTokens.includes("亿") ? "亿 /天" : "万 /天";
  const monthTotalClean = data.monthQuotaTotal.replace(/\s*万$/, "").replace(/\s*亿$/, "");
  const monthTotalUnit = data.monthQuotaTotal.includes("亿") ? "亿" : data.monthQuotaTotal.includes("万") ? "万" : "";
  const monthConsumedClean = usageRate.replace(/%$/, "");
  const monthConsumedUnit = usageRate.endsWith("%") ? "%" : "";
  const monthRemainingClean = data.monthQuotaRemaining.replace(/\s*万$/, "").replace(/\s*亿$/, "");
  const monthRemainingUnit = data.monthQuotaRemaining.includes("亿") ? "亿" : data.monthQuotaRemaining.includes("万") ? "万" : "";

  const quotaColumns = [
    { x: 87, label: "当月分配额度", field: "allocation" },
    { x: 202, label: "当月额度使用率", field: "usageRate" },
    { x: 320, label: "剩余额度", field: "remaining" },
  ] as const;
  const quotaBasisSvg = quotaColumns.map(column => {
    const rows = data.quotaByBasis?.flatMap((row, index) => {
      const value = row[column.field];
      return value ? [`<text x="0" y="${20 + index * 19}" font-size="10" fill="#7D8FA4">${escapeXml(row.label)} <tspan dx="4" font-size="13" font-weight="700" fill="#172033">${escapeXml(value)}</tspan></text>`] : [];
    }) ?? [];
    if (!rows.length) return "";
    return `<g transform="translate(${column.x}, ${kpiTopY})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">${column.label}</text>
      ${rows.join("")}
    </g>`;
  }).join("");
  const legacyQuotaSvg = `
    <!-- 第 1 行：月度额度视角（本月总 Token / Token 消耗总量 / 剩余 Token 总量） -->
    <g transform="translate(87, ${kpiTopY})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">当月分配额度</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(monthTotalClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${monthTotalUnit}</tspan></text>
    </g>

    <g transform="translate(202, ${kpiTopY})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">当月Token使用率</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(monthConsumedClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${monthConsumedUnit}</tspan></text>
    </g>

    <g transform="translate(320, ${kpiTopY})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">${monthly ? "月末剩余额度" : "剩余额度"}</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(monthRemainingClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${monthRemainingUnit}</tspan></text>
    </g>

`;

  return `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${cardWidth} ${cardHeight}" width="${cardWidth}" height="${cardHeight}">
  <!-- Pure White Background -->
  <rect x="0" y="0" width="${cardWidth}" height="${cardHeight}" fill="#FFFFFF"/>

  <g transform="${frame.transform}" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'WenQuanYi Zen Hei', 'Noto Sans CJK SC', sans-serif">
    <!-- Block 1: 顶栏小结 (标题 + 6大数字 2×3) -->
    <text x="87" y="${headerY}" font-size="20" font-weight="700" fill="#172033">${escapeXml(data.enterpriseName)} · Token使用量${monthly ? "月报" : "周报"}<tspan dx="12" font-size="12" font-weight="600" fill="#417EE0">${escapeXml((data.reportMonth ?? data.dateRange).replace(/\s+/g, ""))}</tspan></text>

    <!-- 第 1 行：月度额度 -->
    ${showQuota ? (data.quotaByBasis?.length ? quotaBasisSvg : legacyQuotaSvg) : ""}

    <!-- 第 2 行：本周用量视角（全周总请求次数 / 全周 Token 消耗总量 / 团队日均使用量） -->
    <g transform="translate(87, ${kpiTopY + kpiRowStep})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">${monthly ? "当月总请求次数" : "全周总请求次数"}</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(totalReqClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${monthly ? "万" : "次"}</tspan></text>
    </g>

    <g transform="translate(202, ${kpiTopY + kpiRowStep})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">${monthly ? "当月Token使用量" : "全周Token使用量"}</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(totalTokensClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${totalTokensUnit}</tspan></text>
    </g>

    <g transform="translate(320, ${kpiTopY + kpiRowStep})">
      <text x="0" y="0" font-size="10.5" font-weight="500" fill="#7D8FA4">团队日均使用量</text>
      <text x="0" y="28" font-size="21" font-weight="700" fill="#172033">${escapeXml(dailyTokensClean)} <tspan font-size="15" font-weight="500" fill="#7D8FA4">${dailyTokensUnit}</tspan></text>
    </g>

    <!-- 分割线 1 -->
    <line x1="87" y1="${div1Y}" x2="453" y2="${div1Y}" stroke="#F1F5F9" stroke-width="1" />

    <!-- Block 2: 全员使用量表格 -->
    <text x="87" y="${table1TitleY}" font-size="13" font-weight="700" fill="#172033">人员使用量</text>
    <text x="453" y="${table1TitleY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">使用${totalEmpCount}人</text>

    <!-- 列标题：按比例精细重排，彻底消除长部门重叠 -->
    <text x="96" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="middle">排名</text>
    <text x="112" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4">成员</text>
    <text x="160" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4">所属团队</text>
    <text x="264" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">请求数</text>
    <text x="330" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">${data.reportMonth ? "全月总消耗" : "7天总消耗"}</text>
    <text x="405" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">日均使用量</text>
    <text x="453" y="${table1HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">占比</text>

    <!-- 用户数据行 -->
    ${userRowsSvg}

    <!-- 分割线 2 -->
    <line x1="87" y1="${div2Y}" x2="453" y2="${div2Y}" stroke="#F1F5F9" stroke-width="1" />

    <!-- Block 3: 使用模型表格 -->
    <text x="87" y="${table2TitleY}" font-size="13" font-weight="700" fill="#172033">使用模型</text>
    <text x="453" y="${table2TitleY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">${monthly ? `本月热门 ${data.topModels.length} 个模型` : `共 ${data.totalModels ?? data.topModels.length} 个，展示 Top${data.topModels.length}`}</text>

    <text x="87" y="${table2HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4">模型</text>
    <text x="220" y="${table2HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">${data.reportMonth ? "全月消耗" : "7天消耗"}</text>
    <text x="306" y="${table2HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">日均消耗</text>
    <text x="390" y="${table2HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">请求数</text>
    <text x="453" y="${table2HeaderY}" font-size="10" font-weight="500" fill="#7D8FA4" text-anchor="end">占比</text>

    <!-- 模型数据行 -->
    ${modelRowsSvg}

    <!-- 分割线 3 -->
    <line x1="87" y1="${div3Y}" x2="453" y2="${div3Y}" stroke="#F1F5F9" stroke-width="1" />

    <!-- Block 4: 品牌底栏 -->
    <text x="87" y="${brandTitleY}" font-size="15" font-weight="700" fill="#172033">仟流智算</text>
    <text x="87" y="${brandSubY}" font-size="11" font-weight="500" fill="#7D8FA4" letter-spacing="0.8">Qianliu IC</text>

    <!-- 官方矢量 Logo：38x38，右边缘 X=453，蓝色拐角底部与 Qianliu IC 底线 Y 对齐 -->

  </g>
  <image href="${QIANLIU_LOGO_DATA_URI}" x="${frame.offsetX + 415 * frame.scale}" y="${logoTopY * frame.scale}" width="${38 * frame.scale}" height="${38 * frame.scale}"/>
</svg>
`.trim();
}
