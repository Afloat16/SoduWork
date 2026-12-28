"""Professional profiles and work scenarios. Positions describe long-term expertise, roles grant
platform permissions, workflow nodes assign task responsibility, and capabilities remain
runtime-independent.
"""
from __future__ import annotations

from typing import Iterable

from fastapi import HTTPException
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models
from . import audit, catalog_names, rbac
from .business_records import business_visible, creation_source, record_fields

PROFILE_DEFINITIONS = [
    {"id": "p_solution", "name": "方案顾问", "category": "方案与咨询", "sort": 1,
     "description": "理解业务目标，组织调研、约束、方案与汇报材料。",
     "competencies": ["需求澄清", "方案设计", "行业调研", "结构化表达"]},
    {"id": "p_pm", "name": "产品经理", "category": "产品与体验", "sort": 2,
     "description": "把业务问题转成产品范围、原型、验收标准和迭代计划。",
     "competencies": ["需求分析", "产品规划", "原型", "验收设计"]},
    {"id": "p_design", "name": "设计师", "category": "产品与体验", "sort": 3,
     "description": "负责信息架构、交互体验、视觉表达和设计验收。",
     "competencies": ["信息架构", "交互设计", "视觉设计", "可用性"]},
    {"id": "p_research", "name": "研究员", "category": "研究与分析", "sort": 4,
     "description": "围绕问题检索证据、分析推理、交叉验证并形成可追溯结论。",
     "competencies": ["研究设计", "资料检索", "证据分析", "研究报告"]},
    {"id": "p_data", "name": "数据分析师", "category": "研究与分析", "sort": 5,
     "description": "从数据中建立口径、分析规律并形成可复核的结论与图表。",
     "competencies": ["数据口径", "统计分析", "可视化", "洞察表达"]},
    {"id": "p_dev", "name": "软件工程师", "category": "研发交付", "sort": 6,
     "description": "在受控代码仓库中设计、实现、测试并提交可维护的软件变更。",
     "competencies": ["软件设计", "编码实现", "自动化测试", "代码交付"]},
    {"id": "p_qa", "name": "质量工程师", "category": "研发交付", "sort": 7,
     "description": "设计验证策略、复现缺陷、执行质量门禁并沉淀证据。",
     "competencies": ["测试设计", "缺陷分析", "质量门禁", "验收证据"]},
    {"id": "p_ops", "name": "交付运维", "category": "研发交付", "sort": 8,
     "description": "管理环境、发布、健康检查、回滚与运行稳定性。",
     "competencies": ["环境管理", "持续交付", "可观测性", "故障恢复"]},
    {"id": "p_office", "name": "综合办公", "category": "经营与协作", "sort": 9,
     "description": "处理文档、表格、汇报、会议和日常协同工作。",
     "competencies": ["文档处理", "表格分析", "汇报材料", "协作跟进"]},
]
PROFILE_CATEGORIES = frozenset(item["category"] for item in PROFILE_DEFINITIONS)


SCENARIO_DEFINITIONS = [
    {"key": "project-fix-release", "name": "工程修复与发布", "category": "研发交付", "sort": 20,
     "description": "在已有工程中复现问题、修复、验证、提交代码并发布到目标环境。",
     "positionIds": ["p_dev", "p_qa", "p_ops"],
     "intentHints": ["修复", "缺陷", "bug", "故障", "报错", "发布", "上线", "回归"],
     "requiredCapabilities": ["repository", "terminal"],
     "defaultPluginKey": "project-validation-release",
     "outputContract": {
         "kind": "repository-change",
         "summary": "代码进入仓库并在目标环境完成可验证发布，不返回替代性的压缩包。",
         "deliverables": ["提交记录或变更集", "自动化测试结果", "AI 独立审查结论", "发布与健康检查证据"],
         "acceptance": ["问题可以稳定复现并已修复", "代码与测试已进入仓库", "目标环境可访问", "保留回滚依据"]}},
    {"key": "software-delivery", "name": "软件研发交付", "category": "研发交付", "sort": 10,
     "description": "从需求基线到实现、测试、AI 审查、自动合并、发布和业务验收。",
     "positionIds": ["p_dev", "p_qa", "p_ops", "p_pm"],
     "intentHints": ["开发", "实现", "新增功能", "代码", "接口", "程序", "系统", "重构", "工程"],
     "requiredCapabilities": ["repository", "terminal"],
     "defaultPluginKey": "software-delivery",
     "outputContract": {
         "kind": "repository-change",
         "summary": "以仓库变更、质量证据和环境结果作为交付，不以下载压缩包代替工程交付。",
         "deliverables": ["需求基线", "代码提交", "测试报告", "AI Code Review", "发布记录"],
         "acceptance": ["需求边界明确", "质量门禁通过", "代码已合并", "环境验证通过", "业务验收留痕"]}},
    {"key": "requirement-change-release", "name": "需求变更与发布", "category": "研发交付", "sort": 11,
     "description": "在既有产品和验收基线上分析需求变更影响，完成实现、回归、审查、合并和发布。",
     "positionIds": ["p_pm", "p_dev", "p_qa", "p_ops"],
     "intentHints": ["需求变更", "变更需求", "需求调整", "需求迭代", "改需求", "新增规则", "优化功能"],
     "requiredCapabilities": ["repository", "terminal"],
     "defaultPluginKey": "soduwork-change-149",
     "outputContract": {
         "kind": "repository-change",
         "summary": "交付影响分析、固定代码变更、回归证据、审查结论和目标环境发布结果。",
         "deliverables": ["变更影响与验收基线", "代码提交", "回归测试报告", "AI Code Review", "发布记录"],
         "acceptance": ["变更范围和兼容边界明确", "受影响路径完成回归", "代码已合并", "环境验证通过", "保留回滚依据"]}},
    {"key": "bugfix-release", "name": "Bug 修复与发布", "category": "研发交付", "sort": 12,
     "description": "先复现和定位缺陷，再以最小修复、回归测试、独立审查和可回滚发布完成闭环。",
     "positionIds": ["p_dev", "p_qa", "p_ops"],
     "intentHints": ["bug", "缺陷", "故障", "报错", "异常", "崩溃", "修复 bug", "回归失败"],
     "requiredCapabilities": ["repository", "terminal"],
     "defaultPluginKey": "soduwork-bugfix-149",
     "outputContract": {
         "kind": "repository-change",
         "summary": "交付稳定复现证据、最小根因修复、回归结果、审查结论和目标环境发布结果。",
          "deliverables": ["复现与修复基线", "代码提交", "修复前后回归证据", "AI Code Review", "发布与健康检查证据"],
          "acceptance": ["缺陷可稳定复现或明确阻断", "修复前失败测试与修复后通过证据齐全", "代码已合并", "环境验证通过", "保留回滚依据"]}},
    {"key": "production-release", "name": "独立上线", "category": "研发交付", "sort": 13,
     "description": "对已经合并并留有固定代码版本的任务，独立执行环境审批、部署、健康检查和回执归档。",
     "positionIds": ["p_ops", "p_qa", "p_dev"],
     "intentHints": ["上线", "部署", "发版", "发布生产", "预发布", "回滚", "健康检查"],
     "requiredCapabilities": ["repository"],
     "defaultPluginKey": "project-production-release",
     "outputContract": {
         "kind": "production-release",
         "summary": "只发布已合并的固定代码版本，环境与审批来自环境中心，形成可核对、可回滚的上线回执。",
         "deliverables": ["上线材料核对决定", "环境审批记录", "部署版本", "健康检查证据", "回滚依据"],
         "acceptance": ["代码版本已合并且可追溯", "环境审批完整", "实际部署版本正确", "健康检查通过", "保留一键回滚依据"]}},
    {"key": "product-prototype", "name": "智能体产品设计", "category": "产品与体验", "sort": 30,
     "description": "把业务需求设计成目标、计划、工具、权限、证据与人审完整可见的智能体产品，并输出可交互原型。",
     "positionIds": ["p_pm", "p_design", "p_solution"],
     "intentHints": ["智能体", "agent", "原型", "交互稿", "页面方案", "产品设计", "界面设计", "体验设计"],
     "requiredCapabilities": ["browser", "files"], "defaultPluginKey": "product-prototype",
     "outputContract": {
         "kind": "prototype", "summary": "交付智能体产品契约、可直接打开的交互原型和独立体验审查。",
         "deliverables": ["需求与验收基线", "智能体产品契约", "单文件 HTML 交互原型", "独立体验审查"],
         "acceptance": ["无需安装即可打开", "智能体工作循环可操作", "权限与人审门禁真实可见",
                        "失败重试与人工接管可演示", "成果和验证证据可检查"]}},
    {"key": "document-authoring", "name": "专业文档", "category": "经营与协作", "sort": 31,
     "description": "把材料整理为结构严谨、版式规范、可直接提交的正式 Word 文档。",
     "positionIds": ["p_office", "p_solution", "p_pm"],
     "intentHints": ["word", "文档", "公文", "制度", "正式报告", "建议书", "总结材料"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "document-studio",
     "outputContract": {
         "kind": "document", "summary": "交付可直接提交、事实边界清楚且版式完整的 Word 文档。",
         "deliverables": ["正式 Word 文档", "内容与版式审校结论"],
         "acceptance": ["文件可正常打开", "结构完整", "事实与假设分开", "版式一致"]}},
    {"key": "presentation-production", "name": "演示文稿", "category": "经营与协作", "sort": 32,
     "description": "围绕听众和场合制作故事线清晰、视觉统一、可直接演讲的 PowerPoint。",
     "positionIds": ["p_office", "p_solution", "p_pm", "p_design"],
     "intentHints": ["ppt", "pptx", "演示稿", "汇报材料", "路演", "课件", "幻灯片"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "presentation-studio",
     "outputContract": {
         "kind": "presentation", "summary": "交付可直接演讲、逐页验过的 PowerPoint。",
         "deliverables": ["正式演示文稿", "故事线与视觉审查结论"],
         "acceptance": ["文件可正常打开", "重点清楚", "适合投屏", "无溢出和残留占位符"]}},
    {"key": "spreadsheet-analysis", "name": "表格与数据", "category": "研究与分析", "sort": 33,
     "description": "整理原始数据、明确指标口径并交付公式和图表可复核的 Excel 工作簿。",
     "positionIds": ["p_data", "p_office", "p_solution"],
     "intentHints": ["excel", "xlsx", "表格分析", "数据清洗", "透视表", "公式", "台账"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "spreadsheet-analyst",
     "outputContract": {
         "kind": "spreadsheet", "summary": "交付保留来源、口径明确且关键数字可复核的 Excel。",
         "deliverables": ["分析工作簿", "口径与数据质量说明", "独立复核结论"],
         "acceptance": ["文件可正常打开", "源数据可追溯", "公式无错误", "结论与数据一致"]}},
    {"key": "meeting-followup", "name": "会议到行动", "category": "经营与协作", "sort": 34,
     "description": "把会议材料整理成忠于原文的纪要、决策和可追踪行动清单。",
     "positionIds": ["p_office", "p_pm", "p_solution"],
     "intentHints": ["会议纪要", "会议记录", "会议转写", "行动项", "会后跟进"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "meeting-to-action",
     "outputContract": {
         "kind": "meeting-result", "summary": "交付正式纪要和有负责人、时间与完成标准的行动清单。",
         "deliverables": ["会议纪要", "行动项工作簿", "忠实性复核结论"],
         "acceptance": ["不编造决策和责任人", "分歧与待确认项保留", "行动项可追踪"]}},
    {"key": "knowledge-synthesis", "name": "材料研读与综述", "category": "研究与分析", "sort": 35,
     "description": "从多份材料中提取事实、识别版本冲突并形成带来源定位的知识综述。",
     "positionIds": ["p_research", "p_solution", "p_office"],
     "intentHints": ["材料综述", "资料汇总", "多份材料", "制度汇总", "知识整理", "材料对比"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "knowledge-synthesis",
     "outputContract": {
         "kind": "knowledge-brief", "summary": "交付关键结论可回到原材料定位的知识综述。",
         "deliverables": ["知识综述", "来源映射", "冲突与未知项清单"],
         "acceptance": ["来源可定位", "版本冲突不被隐藏", "事实与推断分开", "不访问未授权材料"]}},
    {"key": "research-analysis", "name": "调研与研究", "category": "研究与分析", "sort": 40,
     "description": "围绕明确问题检索来源、整理证据、分析并形成可复核结论。",
     "positionIds": ["p_research", "p_data", "p_solution"],
     "intentHints": ["研究", "调研", "文献", "证据", "数据分析", "行业分析", "竞品分析", "研究报告"],
     "requiredCapabilities": ["browser", "files"], "defaultPluginKey": "deep-research",
     "outputContract": {
         "kind": "evidence-report", "summary": "报告中的关键结论能够追溯到来源、数据或推理过程。",
         "deliverables": ["研究问题与范围", "来源清单", "分析过程", "结论与限制"],
         "acceptance": ["来源可追溯", "事实与判断分开", "结论回应研究问题", "不确定性明确"]}},
    {"key": "solution-design", "name": "方案策划", "category": "方案与咨询", "sort": 50,
     "description": "澄清目标和约束，形成有依据、可比较、可执行的业务或技术方案。",
     "positionIds": ["p_solution", "p_pm", "p_design"],
     "intentHints": ["方案", "规划", "咨询", "投标", "汇报", "路线图", "可行性", "建议书"],
     "requiredCapabilities": ["browser", "files"], "defaultPluginKey": "ai-errand",
     "outputContract": {
         "kind": "proposal", "summary": "方案说明目标、依据、取舍、实施路径和验收方式。",
         "deliverables": ["问题定义", "现状与约束", "备选方案", "推荐方案", "实施计划"],
         "acceptance": ["目标和边界清楚", "关键判断有依据", "取舍可解释", "行动项可执行"]}},
    {"key": "general-office", "name": "综合办公", "category": "经营与协作", "sort": 90,
     "description": "整理文档、表格、汇报、会议纪要、日报周报等日常工作。",
     "positionIds": ["p_office"],
     "intentHints": ["文档", "材料", "ppt", "表格", "总结", "日报", "周报", "会议纪要", "整理", "邮件"],
     "requiredCapabilities": ["files"], "defaultPluginKey": "ai-errand",
     "outputContract": {
         "kind": "office-artifact", "summary": "交付可直接使用的办公成果，并保留来源和关键处理说明。",
         "deliverables": ["最终成果文件", "处理说明"],
         "acceptance": ["内容完整", "格式可用", "关键信息准确", "文件可正常打开"]}},
]


def _validate_array_fields(body: dict, *fields: str) -> None:
    for field in fields:
        value = body.get(field)
        if value is not None and not isinstance(value, (list, tuple)):
            raise ValueError(f"{field} 必须是数组")


def _items(value, *, limit: int, length: int) -> list[str]:
    out: list[str] = []
    for raw in value or []:
        item = str(raw or "").strip()[:length]
        if item and item not in out:
            out.append(item)
        if len(out) >= limit:
            break
    return out


def _contract(value) -> dict:
    raw = dict(value or {})
    return {
        "kind": str(raw.get("kind") or "artifact").strip()[:40] or "artifact",
        "summary": str(raw.get("summary") or "").strip()[:300],
        "deliverables": _items(raw.get("deliverables"), limit=16, length=120),
        "acceptance": _items(raw.get("acceptance"), limit=16, length=180),
    }


def profession_api(
    row: models.Position, *, mine: bool = False, inherited: bool = False
) -> dict:
    return {
        "id": row.id, "orgId": row.org_id, "name": row.name,
        "category": row.category or "", "description": row.description or "",
        "competencies": list(row.competencies or []), "sort": row.sort,
        "isSystem": bool(row.is_system), "mine": bool(mine),
        "inherited": bool(inherited), "enabled": not row.is_archived,
        **record_fields(row),
    }

def scenario_api(row: models.WorkScenario, *, inherited: bool = False) -> dict:
    return {
        "id": row.id, "orgId": row.org_id, "key": row.key, "name": row.name,
        "category": row.category or "", "description": row.description or "",
        "positionIds": list(row.position_ids or []),
        "intentHints": list(row.intent_hints or []),
        "requiredCapabilities": list(row.required_capabilities or []),
        "defaultPluginKey": row.default_plugin_key or "",
        "outputContract": _contract(row.output_contract),
        "enabled": bool(row.enabled), "isSystem": bool(row.is_system),
        "inherited": bool(inherited), "sort": row.sort,
    }


async def _org_chain(session: AsyncSession, org_id: str | None) -> list[str]:
    """Return the root-to-current organization inheritance chain, safely handling missing links and
    cycles.
    """
    if not org_id:
        return []
    parents = dict((await session.execute(select(
        models.OrgUnit.id, models.OrgUnit.parent_id))).all())
    chain: list[str] = []
    seen: set[str] = set()
    current = org_id
    while current and current not in seen:
        seen.add(current)
        chain.append(current)
        current = parents.get(current)
    chain.reverse()
    return chain


def assignable_professions():
    visible_orgs = select(models.OrgUnit.id).where(business_visible(models.OrgUnit))
    return select(models.Position).where(business_visible(models.Position), or_(
        models.Position.org_id.is_(None), models.Position.org_id.in_(visible_orgs)))


async def profession_rows(
    session: AsyncSession, org_id: str | None
) -> list[models.Position]:
    chain = await _org_chain(session, org_id)
    query = assignable_professions().where(or_(
        models.Position.org_id.is_(None),
        models.Position.org_id.in_(chain or {"__none__"}),
    ))
    rows = list((await session.execute(query)).scalars().all())
    rows.sort(key=lambda row: (row.sort, row.name.lower()))
    return rows


async def scenario_rows(
    session: AsyncSession, org_id: str | None
) -> list[models.WorkScenario]:
    chain = await _org_chain(session, org_id)
    query = select(models.WorkScenario).where(or_(
        models.WorkScenario.org_id.is_(None),
        models.WorkScenario.org_id.in_(chain or {"__none__"}),
    ))
    rows = list((await session.execute(query)).scalars().all())
    order = {None: -1, **{oid: index for index, oid in enumerate(chain)}}
    effective: dict[str, models.WorkScenario] = {}
    for row in sorted(rows, key=lambda item: order.get(item.org_id, -1)):
        effective[row.key] = row
    out = [row for row in effective.values() if row.enabled]
    out.sort(key=lambda row: (row.sort, row.name.lower()))
    return out


def _matched_hints(text: str, scenario: models.WorkScenario) -> list[str]:
    low = str(text or "").lower()
    return [hint for hint in (scenario.intent_hints or []) if str(hint).lower() in low]


def recommend_from_rows(
    text: str,
    scenarios: Iterable[models.WorkScenario],
    position_ids: Iterable[str] = (),
    *,
    explicit_key: str = "",
    project_id: str = "",
) -> dict:
    rows = list(scenarios)
    if not rows:
        return {}
    if explicit_key:
        chosen = next((row for row in rows if row.key == explicit_key), None)
        if chosen:
            return {"scenario": scenario_api(chosen), "matchedBy": "explicit",
                    "reason": "使用你确认的工作场景"}

    positions = set(str(item) for item in position_ids or [])
    ranked = []
    for row in rows:
        hits = _matched_hints(text, row)
        score = sum(4 + min(len(str(hint)), 6) for hint in hits)
        overlap = positions.intersection(row.position_ids or [])
        if overlap:
            score += 2
        if project_id and row.category == "研发交付":
            score += 2
        ranked.append((score, len(hits), -row.sort, row, hits, overlap))
    ranked.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    score, _count, _sort, chosen, hits, overlap = ranked[0]

    matched_by = "intent"
    if score <= 2:
        profile_choice = next((
            item for item in ranked if item[5] and item[3].key != "general-office"), None)
        if profile_choice:
            _score, _count, _sort, chosen, hits, overlap = profile_choice
            matched_by = "profession"
        else:
            chosen = next((row for row in rows if row.key == "general-office"), rows[0])
            hits, overlap = [], set()
            matched_by = "fallback"

    if hits:
        reason = "识别到“" + "、".join(str(item) for item in hits[:3]) + "”"
    elif overlap:
        reason = "结合当前承办人的职业画像"
    else:
        reason = "未发现需要专门方法的信号，先按通用办公场景处理"
    return {"scenario": scenario_api(chosen), "matchedBy": matched_by, "reason": reason}


async def recommend(
    session: AsyncSession,
    text: str,
    org_id: str | None,
    position_ids: Iterable[str] = (),
    *,
    explicit_key: str = "",
    project_id: str = "",
) -> dict:
    return recommend_from_rows(
        text, await scenario_rows(session, org_id), position_ids,
        explicit_key=explicit_key, project_id=project_id)


async def catalog_for_user(
    session: AsyncSession,
    org_id: str | None,
    position_ids: Iterable[str],
    *,
    text: str,
) -> dict:
    """Load the effective scenarios once for the parser and its recommendation."""
    scenarios = await scenario_rows(session, org_id)
    return {
        "scenarios": [scenario_api(row, inherited=bool(org_id and row.org_id != org_id))
                      for row in scenarios],
        "recommendation": recommend_from_rows(text, scenarios, position_ids),
    }


async def _owner_context(session: AsyncSession, owner_id: str | None) -> tuple[str | None, list[str]]:
    if not owner_id:
        return None, []
    client = await session.get(models.Client, owner_id)
    user = await session.get(models.User, client.user_ref) if client and client.user_ref else None
    return (user.org_id if user else None), list(user.positions or []) if user else []


def routing_snapshot(result: dict) -> dict:
    scene = dict(result.get("scenario") or {})
    if not scene:
        return {}
    return {
        "schemaVersion": 1,
        "scenarioKey": scene.get("key") or "",
        "scenarioName": scene.get("name") or "",
        "category": scene.get("category") or "",
        "matchedBy": result.get("matchedBy") or "",
        "reason": result.get("reason") or "",
        "professionIds": list(scene.get("positionIds") or []),
        "requiredAgentCapabilities": list(scene.get("requiredCapabilities") or []),
        "defaultPluginKey": scene.get("defaultPluginKey") or "",
        "outputContract": _contract(scene.get("outputContract")),
    }


async def enrich_task_data(
    session: AsyncSession,
    owner_id: str | None,
    data: dict,
    *,
    org_id: str | None = None,
    position_ids: Iterable[str] | None = None,
) -> dict:
    out = dict(data or {})
    if org_id is None and position_ids is None:
        org_id, positions = await _owner_context(session, owner_id)
    else:
        positions = list(position_ids or [])
    text = "\n".join([
        str(out.get("title") or ""), str(out.get("note") or ""),
        " ".join(str(item) for item in (out.get("tags") or []))])
    result = await recommend(
        session, text, org_id, positions,
        explicit_key=str(out.get("workScenarioKey") or ""),
        project_id=str(out.get("projectId") or ""))
    snapshot = routing_snapshot(result)
    if snapshot:
        # Recommendations describe the work; they must not erase the user's
        # chosen Agent/model or explicit direct-vs-workflow decision.
        selected = out.get("workRouting")
        selected = selected if isinstance(selected, dict) else {}
        context = selected.get("executionContext")
        if isinstance(context, dict) and context.get("strategy") in {"direct", "workflow", "plugin"}:
            from .execution_context import public
            snapshot["executionContext"] = public(context)
            snapshot["selectedStrategy"] = context["strategy"]
            binding = selected.get("workflowBindingId")
            if context["strategy"] == "workflow" and binding:
                snapshot["workflowBindingId"] = str(binding)[:80]
        out["workScenarioKey"] = snapshot["scenarioKey"]
        out["workScenarioName"] = snapshot["scenarioName"]
        out["workRouting"] = snapshot
    return out


async def _catalog_management_scope(
    session: AsyncSession, actor: models.User, source_id: str, target_id: str,
) -> set[str]:
    """Even a platform administrator must keep historical data in its own company."""
    scope = await rbac.scope_org_ids(session, actor)
    if scope is not None and not {source_id, target_id} <= scope:
        raise HTTPException(403, "只能在自己管辖的部门内操作")
    source = await session.get(models.OrgUnit, source_id, populate_existing=True)
    target = source if source_id == target_id else await session.get(
        models.OrgUnit, target_id, populate_existing=True)
    if not source or not target:
        raise HTTPException(400, "部门不存在")
    company = await rbac.company_org_ids_for_org(session, source_id)
    if target_id not in company:
        raise HTTPException(403, "不能跨企业迁移")
    if source.is_archived or target.is_archived:
        raise HTTPException(409, "请先恢复已归档的部门")
    if (source.data_source == "test") != (target.data_source == "test"):
        raise HTTPException(409, "测试部门与非测试部门之间不能迁移")
    return company if scope is None else company.intersection(scope)


async def _profession_blocker(
    session: AsyncSession, position_id: str, target_id: str | None = None,
) -> str:
    """Moving preserves references in the new subtree. Deleting invalidates all of them."""
    visible = await rbac.subtree_org_ids(session, target_id) if target_id else set()
    for model, column, label in (
        (models.User, models.User.positions, "员工"),
        (models.WorkScenario, models.WorkScenario.position_ids, "历史工作场景"),
    ):
        query = select(column)
        if visible:
            query = query.where(or_(model.org_id.is_(None), model.org_id.not_in(visible)))
        if any(position_id in (ids or []) for ids in await session.scalars(query)):
            return label
    return ""


async def save_profession(
    session: AsyncSession,
    body: dict,
    org_id: str | None,
    current: models.Position | None = None,
    *, actor: models.User | None = None,
) -> models.Position:
    """Save a professional profile without granting platform permissions."""
    from uuid import uuid4

    moving = current is not None and current.org_id != org_id
    if current is not None:
        if current.is_system or not current.org_id:
            raise ValueError("只能修改本组织的职业画像")
        if "dataSource" in body and body["dataSource"] != current.data_source:
            raise ValueError("请通过数据来源管理修改来源")
        if moving:
            if actor is None or not org_id:
                raise ValueError("请指定有效的所属部门")
            await _catalog_management_scope(session, actor, current.org_id, org_id)
            if current.is_archived or body.get("isArchived") is True or body.get("enabled") is False:
                raise HTTPException(409, "不能迁移已归档的职业画像")
            blocker = await _profession_blocker(session, current.id, org_id)
            if blocker:
                raise HTTPException(409, f"迁移后仍有{blocker}无法使用此职业画像，请先调整引用")
    parent = await session.get(models.OrgUnit, org_id, populate_existing=True) if org_id else None
    if org_id and not parent:
        raise ValueError("部门不存在")
    if parent and parent.is_archived:
        raise ValueError("请先恢复所属部门")
    if current is not None and not moving and body.keys() == {"orgId"}:
        # Retrying a completed move must not normalize legacy values or add an audit event.
        return current
    if "enabled" in body and type(body["enabled"]) is not bool:
        raise ValueError("enabled 必须是布尔值")
    if "isArchived" in body and type(body["isArchived"]) is not bool:
        raise ValueError("isArchived 必须是布尔值")
    if "enabled" in body and "isArchived" in body and body["enabled"] == body["isArchived"]:
        raise ValueError("启用与归档状态冲突")
    raw_name = body.get("name", current.name if current else "")
    if raw_name is not None and not isinstance(raw_name, str):
        raise ValueError("职位名称必须是字符串")
    name = (raw_name or "").strip()
    if not name:
        raise ValueError("请填写职业名称")
    if len(name) > 48:
        raise ValueError("职位名称不能超过 48 个字符")
    await catalog_names.require_available(
        session, models.Position, name, "当前组织已经有同名职业画像",
        models.Position.org_id == org_id, exclude_id=current.id if current else None)
    row = current or models.Position(
        id="pos_" + uuid4().hex[:12], org_id=org_id, is_system=False)
    if current is None:
        row.data_source = creation_source(actor, body.get("dataSource"), parent=parent)
    raw_category = body.get("category", current.category if current else "")
    if raw_category is not None and not isinstance(raw_category, str):
        raise ValueError("职位类别必须是字符串")
    category = (raw_category or "").strip()[:40]
    if not category:
        category = "经营与协作"
    if category not in PROFILE_CATEGORIES and (current is None or "category" in body):
        raise ValueError("职位类别不受支持")
    _validate_array_fields(body, "competencies")
    try:
        competencies = _items(
            body.get("competencies", current.competencies if current else []),
            limit=30, length=80)
    except (TypeError, ValueError) as error:
        raise ValueError("competencies 必须是数组") from error
    try:
        sort = int(body.get("sort", current.sort if current else 0) or 0)
    except (TypeError, ValueError):
        raise ValueError("排序必须是整数") from None
    if "enabled" in body:
        row.is_archived = not body["enabled"]
    elif "isArchived" in body:
        row.is_archived = body["isArchived"]
    # Partial updates must not reformat omitted legacy attributes.
    if current is None or "name" in body:
        row.name = name
    if current is None or "category" in body:
        row.category = category
    if current is None or "description" in body:
        row.description = str(body.get(
            "description", current.description if current else "") or "").strip()[:400]
    if current is None or "competencies" in body:
        row.competencies = competencies
    if current is None or "sort" in body:
        row.sort = max(0, min(sort, 9999))
    if current is None:
        session.add(row)
    elif actor is not None:
        detail: dict[str, object] = {"fields": sorted(body)}
        if moving:
            detail.update(orgFrom=row.org_id, orgTo=org_id)
        audit.add(session, actor, "profession.update", "position", row.id, row.name, detail)
    row.org_id = org_id
    await session.commit()
    await session.refresh(row)
    return row


async def delete_profession(session: AsyncSession, row: models.Position) -> str:
    """Delete an unused organization profile, returning empty on success."""
    if row.is_system or row.org_id is None:
        return "平台职业是只读基线，不能删除"
    blocker = await _profession_blocker(session, row.id)
    if blocker:
        return f"仍有{blocker}引用该职业画像，请先替换相关引用。"
    await session.delete(row)
    await session.commit()
    return ""


def _reference_api(row: models.WorkScenario) -> dict:
    return {
        "id": row.id, "orgId": row.org_id, "key": row.key, "name": row.name,
        "enabled": row.enabled, "positionIds": list(row.position_ids or []),
    }


async def scenario_references(
    session: AsyncSession, actor: models.User, org_id: str, position_id: str | None,
) -> list[dict]:
    """List local blockers, including disabled overrides hidden by normal resolution."""
    scene = models.WorkScenario
    managed = await _catalog_management_scope(session, actor, org_id, org_id)
    orgs = {org_id}
    if position_id is not None:
        profile = await session.get(models.Position, position_id)
        if profile is None or profile.org_id != org_id or profile.is_system:
            raise HTTPException(404, "该部门的职业画像不存在")
        # A previous reorganization can leave a reference outside the current subtree.
        orgs = managed
    rows = await session.scalars(select(scene).where(
        scene.org_id.in_(orgs), scene.is_system.is_(False)).order_by(scene.org_id, scene.key))
    return [_reference_api(row) for row in rows
            if position_id is None or position_id in (row.position_ids or [])]


async def move_scenario_reference(
    session: AsyncSession, actor: models.User, source_id: str, scenario_id: str,
    target_id: str, replacements: dict[str, str],
) -> dict:
    """Move one local row and/or explicitly replace its profile references, atomically."""
    managed = await _catalog_management_scope(session, actor, source_id, target_id)
    scene = models.WorkScenario
    row = await session.get(scene, scenario_id)
    if row is None or row.is_system or row.org_id != source_id:
        raise HTTPException(404, "该部门的历史工作场景不存在")
    moving = source_id != target_id
    if not moving and not replacements:
        raise HTTPException(400, "请选择其他部门或指定需要替换的画像")
    if moving:
        # Test the physical key, never the effective catalog which hides disabled rows.
        occupied = await session.scalar(select(scene.id).where(
            scene.org_id == target_id, scene.key == row.key))
        if occupied is not None:
            raise HTTPException(409, "目标部门已有同键工作场景，不能覆盖")
        if row.default_plugin_key:
            from ..automation_models import Plugin
            changed = (await rbac.ancestor_org_ids(session, source_id)
                       ^ await rbac.ancestor_org_ids(session, target_id))
            if await session.scalar(select(Plugin.id).where(
                    Plugin.key == row.default_plugin_key, Plugin.org_id.in_(changed)).limit(1)):
                raise HTTPException(409, "迁移会改变场景默认插件的所属范围")
    before = row.position_ids
    if not isinstance(before, list) or not all(isinstance(pid, str) for pid in before):
        raise HTTPException(409, "场景中的职业画像引用格式异常")
    invalid_ids = set()
    if replacements:
        if any(old not in before or old == new for old, new in replacements.items()):
            raise HTTPException(400, "请仅替换该场景实际引用的职业画像")
        editable = set(await session.scalars(select(models.Position.id).where(
            models.Position.id.in_(replacements.keys()), models.Position.org_id.in_(managed),
            models.Position.is_system.is_(False))))
        invalid_ids = replacements.keys() - editable
        if invalid_ids and (moving or not actor.is_super):
            raise HTTPException(403, "只能替换管理范围内的自建职业画像")
        if invalid_ids:
            # Super admins may repair missing or foreign IDs in place. Never rewrite
            # platform mappings or presume that an orphaned department belongs elsewhere.
            protected = select(models.Position.id).where(
                models.Position.id.in_(invalid_ids), or_(
                    models.Position.is_system.is_(True), models.Position.org_id.is_(None),
                    models.Position.org_id.not_in(select(models.OrgUnit.id))))
            if await session.scalar(protected.limit(1)) is not None:
                raise HTTPException(403, "不能替换平台画像或部门归属不明的画像")
    after = [replacements.get(pid, pid) for pid in before]
    if len(set(after)) != len(after):
        raise HTTPException(409, "替换后存在重复的职业画像引用")
    required = set(after if moving else replacements.values())
    if required and not required <= {p.id for p in await profession_rows(session, target_id)}:
        raise HTTPException(409, "场景引用的职业画像在目标部门不可用")
    row.org_id = target_id
    if replacements:
        row.position_ids = after
    audit.add(session, actor, "work_scenario.update", "work_scenario", row.id, row.name, {
        "orgFrom": source_id, "orgTo": target_id, "key": row.key, "enabled": row.enabled,
        "positionReplacements": replacements,
        **({"invalidPositionIds": sorted(invalid_ids)} if invalid_ids else {}),
    })
    result = _reference_api(row)
    await session.commit()
    return result


def check_profession_ids(value, visible_positions: set[str]) -> list[str]:
    position_ids = _items(value, limit=100, length=36)
    if any(item not in visible_positions for item in position_ids):
        raise ValueError("职业画像不属于当前员工所在组织")
    return position_ids


async def validate_profession_ids(
    session: AsyncSession, org_id: str | None, value, *, retained: Iterable[str] = ()
) -> list[str]:
    visible_positions = {row.id for row in await profession_rows(session, org_id)}
    return check_profession_ids(value, visible_positions.union(retained or ()))


async def bootstrap(session: AsyncSession) -> None:
    """Seed platform profiles and scenarios; organization scenarios override matching keys."""
    for item in PROFILE_DEFINITIONS:
        row = await session.get(models.Position, item["id"])
        if row is None:
            row = models.Position(id=item["id"], is_system=True, data_source="business")
            session.add(row)
        row.org_id = None
        row.name = item["name"]
        row.category = item["category"]
        row.description = item["description"]
        row.competencies = list(item["competencies"])
        row.sort = item["sort"]
        row.is_system = True

    for item in SCENARIO_DEFINITIONS:
        row = (await session.execute(select(models.WorkScenario).where(
            models.WorkScenario.org_id.is_(None),
            models.WorkScenario.key == item["key"]).limit(1))).scalar_one_or_none()
        if row is None:
            row = models.WorkScenario(org_id=None, key=item["key"], is_system=True)
            session.add(row)
        row.name = item["name"]
        row.category = item["category"]
        row.description = item["description"]
        row.position_ids = list(item["positionIds"])
        row.intent_hints = list(item["intentHints"])
        row.required_capabilities = list(item["requiredCapabilities"])
        row.default_plugin_key = item["defaultPluginKey"]
        row.output_contract = _contract(item["outputContract"])
        row.enabled = True
        row.is_system = True
        row.sort = item["sort"]
    await session.commit()
