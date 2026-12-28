'use strict';

// Inspect only the user's current utterance. A public fact can need verification
// even when the user hasn't requested any other action. Never turn an arbitrary
// prompt (or any conversation history) into a search-engine query.
const noNetwork = [
  /离线|断网|禁网|(?:不|无需|禁[止用]|请勿|别|严禁)[^,。;!?]{0,20}(?:[联连]网|上网|搜|检索|浏览|查|工具|外网|网络|互联网|网[站页]|站点|在线|外部|外发|browser|web|internet|online)/i,
  /(?:只|仅)(?:用|使用|依据|参考|依赖|根据|基于|凭|靠).{0,12}(?:记忆|知识|训练|附件|材料|资料|上下文|知道|信息)/,
  /\b(?:only|solely|just)\b.{0,25}\b(?:training|knowledge|memory)\b/i,
  /\boffline\b|\b(?:no|without|never|do not|don['’]t|avoid)\b.{0,30}\b(?:web|internet|online|network|search\w*|brows\w*|tools?|external|look\w* up|websites?|sites?|urls?)\b/i,
];
const otherTask = [
  /翻译|译成|改写|润色|造句|示例|举例|模拟|假设|复制|原样|原封不动|转换为|转成|复述|这句话|下列文字|文字内容|什么叫|定义|一词|这个词/,
  /写作|写一|帮我写|生成|编写|制作|创建|绘制|设计|整理成|脚本|编程|切换到|设置为|改成/,
  /如何(?:查|搜|写|获取|实现|判断|部署|安装)|怎么(?:查|找|写|获取|实现|搜索)|为什么|解释|升级到|更新到|修改|运行|部署|提交|下载|发送|打开|访问链接|安装(?!了|的)/,
  /\b(?:translate|rewrite|rephrase|example|write|generate|create|install|deploy|download|open|implement|explain|copy|repeat|convert|draft|design|why|how (?:can|do|to))\b/i,
];
const privateContext = [
  /附件|文档中|截图|本地(?!时间)|本机|项目|仓库|数据库|代码|文件|插件|内网|私有|内部|团队|公司里|密钥|密码|凭证|令牌/,
  /\b(?:private|repo|repository|project|database|sql|attachment|file|local|password|secret|api[- ]?key|token)\b/i,
  /[@/\\_\x00-\x1f`<>]|\w+\.(?!js\b)[a-z]{2,}|\d{6}/i,
];
const models = /模型|\b(?:llms?|models?)\b/i;
const nonAiModel = /汽车|玩具|飞机|数学|数据模型|商业模型|\b(?:cars?|vehicle|airplane|toy|business|data) models?\b/i;
const modelList = /大(?:语言)?模型|语言模型|多模态模型|(?:AI|最新的?|新|哪些|主流|目前|当前|最近)\s*模型|\b(?:llms?|(?:latest|newest|ai|language) models?)\b/i;
const catalog = /SoduWork|本(?:软件|应用|系统|机)|当前(?:环境|账户|账号|会话)|[账帐]号|账户|我的|(?:^|请问|目前|现在)我(?:现在|目前)?(?:可|能|有)|我(?:能用|可以用|可用)|(?:已经|已)(?:配置|开通|安装|启用)|模型(?:列表|选择器|目录)里|可供我|可选模型|有哪些模型可用|\b(?:my|to me|can I use|do I have|this account|configured|installed)\b/i;
const clock = /几月几|几号|星期几|周几|礼拜几|几点|(?:今天|现在|当前|北京|本地)(?:是|的)?(?:日期|时间|哪天|什么日子)|(?:距离|还有|过去|相差|之后|截止).{0,20}(?:多少|几)天|(?:几|\d+)天[前后].{0,10}哪天|\b(?:what(?:'s| is)? (?:the )?(?:current )?(?:time|date|day)|how many days (?:until|since)|today['’]s date)\b/i;
const explicit = /联网(?:查|搜|核实|确认|看)|上网(?:查|搜|看)|搜索(?!引擎)|搜一搜|\b(?:search|check|browse) (?:the )?(?:web|internet|online)\b|\blook up\b/i;
const current = /最新|目前|现在|如今|现有|当前|最近|近期|近来|实时|当下|现阶段|刚(?:刚)?(?:发布|推出)|新模型|今天|今日|本周|本月|今年|\b(?:latest|newest|current(?:ly)?|recent(?:ly)?|today|now|this (?:week|month|year)|just released)\b/i;
const availability = /(?:还|是否|能否|可以|能)(?:可以|能|继续|正常)?(?:使用|调用|用|可用|支持)|仍(?:然)?可用|停服|下线|\b(?:still (?:available|supported)|can I still use|discontinued)\b/i;
const version = /稳定版|正式版|\bstable (?:release|version)\b/i;

// Only constants may cross the browser boundary. Match aliases locally and
// deliberately leave the query empty for an unknown or potentially private topic.
const providers = [
  [/\b(?:openai|chatgpt|gpt(?:-?\d[.\do]*)?)\b/i, 'OpenAI'],
  [/\b(?:anthropic|claude)\b/i, 'Anthropic Claude'],
  [/\b(?:google|gemini)\b|谷歌/i, 'Google Gemini'],
  [/\bdeepseek\b|深度求索/i, 'DeepSeek'],
  [/\bqwen\b|通义千问/i, 'Qwen'],
  [/\bglm(?:-?\d[.\d]*)?\b|智谱/i, '智谱 GLM'],
];
const software = [
  [/\bpython\b/i, 'Python'],
  [/\bnode(?:\.js)?\b/i, 'Node.js'],
  [/\b(?:chrome|chromium)\b/i, 'Chrome'],
];

function classify(input) {
  const text = typeof input === 'string' ? input.normalize('NFKC').trim() : '';
  const offline = noNetwork.some(pattern => pattern.test(text));
  function route(kind, query = '', topic = 'general') {
    return { kind, topic, query: offline ? '' : query, offline };
  }
  if (!text || text.length > 220 || otherTask.some(pattern => pattern.test(text))) return route('stable');
  if (models.test(text) && nonAiModel.test(text)) return route('stable');
  if (models.test(text) && catalog.test(text) && /哪些|可选|可用|能用|可使用|列表|目录|清单|列出|\b(?:available|list|what|which)\b/i.test(text)) {
    return route('catalog');
  }
  if (privateContext.some(pattern => pattern.test(text))) return route('stable');

  const search = explicit.test(text);
  const changing = current.test(text);
  // Asking whether Python can be used to solve a problem isn't a release check.
  const product = software.find(([pattern]) => pattern.test(text))?.[1];
  if (product) {
    if (version.test(text) || (changing || search) && /版本|发布|\b(?:versions?|releases?)\b/i.test(text)) {
      return route('web', product + ' latest stable release');
    }
    return route('stable');
  }
  const subjects = providers.filter(([pattern]) => pattern.test(text));
  const subject = subjects.length === 1 ? subjects[0][1] : undefined;
  if (subject && (availability.test(text) || version.test(text) ||
    (changing || search) && /模型|版本|发布|动态|推出|可用|支持|新闻|\b(?:models?|versions?|release\w*|news|updates?)\b/i.test(text))) {
    const detail = availability.test(text) ? 'availability support deprecations' :
      models.test(text) ? 'latest models' :
      /版本|稳定版|正式版|\bversion\b/i.test(text) ? 'latest stable release' : 'latest releases news';
    return route('web', subject + ' ' + detail);
  }
  if ((changing || search) && (modelList.test(text) || (subjects.length > 1 && models.test(text)))) {
    return route('web', '最新大语言模型 发布 官方', 'models');
  }
  if (changing && /人工智能|\bAI\b/i.test(text) && /行业|动态|新闻|发生|\b(?:industry|news|happened)\b/i.test(text)) {
    return route('web', 'AI 行业 最新动态');
  }
  if (/天气|气温|\b(?:weather|temperature)\b/i.test(text) && (changing || search || /明天|预报|\b(?:forecast|tomorrow)\b/i.test(text))) {
    const city = ['北京', '上海', '杭州', '广州', '深圳', '成都', 'Beijing', 'Shanghai', 'London', 'Tokyo', 'New York']
      .find(name => text.toLowerCase().includes(name.toLowerCase()));
    return route('web', city ? city + ' 天气预报' : '');
  }
  if (clock.test(text)) return route('clock');
  if (search || changing && /新闻|汇率|价格|股价|行情|版本|发布|\b(?:price|news|version|exchange rate)\b/i.test(text)) {
    return route('web');
  }
  return route('stable');
}

module.exports = { classify };
