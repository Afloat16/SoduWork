(function (global) {
  'use strict';
  const strings = {
    'zh-CN': {
      steps: ['称呼', '常做的事', '设备设置'],
      titles: ['欢迎来到 SoduWork', '你想用 SoduWork 做什么？', '设置这台电脑'],
      hints: ['从你的称呼开始。', '选几个常做的任务，新对话会显示相应的建议。', '按你的习惯选择工作目录和需求提醒。'],
      name: '怎么称呼你', source: '你是从哪里知道 SoduWork 的（选填）',
      sources: ['同事推荐', 'GitHub', '搜索', '社区', '其他'],
      uses: '主要用途（可多选）', purposes: ['开发与测试', '文档办公', '数据分析', '学习调研', '其他'],
      used: '用过哪些 AI 工具（选填）', tools: ['Codex', 'Claude Code', 'Cursor', 'Kimi', '其他'],
      starters: ['排查一处代码问题', '整理一份工作文档', '分析一份数据', '整理调研提纲', '拆解一个工作任务'],
      prompts: ['请帮我排查一个代码问题，先列出需要的复现信息。', '请帮我把接下来提供的资料整理成一份结构清晰的工作文档。', '请帮我检查一份数据的质量，并概括主要发现。', '请帮我拟一份调研提纲，包括问题、资料来源和输出格式。', '请帮我把接下来描述的工作拆成可执行的步骤。'],
      private: '称呼会更新账号昵称，其他回答保存在此设备。',
      folder: '工作目录', folderPick: '选择文件夹', folderDefault: '使用默认工作目录',
      remind: '未完成需求提醒', reminders: ['关闭', '轻柔', '明显'],
      computer: '操作电脑', computerInfo: '打开新对话后，在「添加与设置」的能力菜单中按次选择。',
      skip: '跳过', back: '上一步', next: '继续', finish: '完成设置', edit: '个性化设置',
      progress: '设置进度', suggested: '新对话建议', failure: '设置未能全部保存，请重试。',
      folderFailure: '未能选择文件夹，请重试。'
    },
    'en-US': {
      steps: ['Your name', 'Your work', 'This device'],
      titles: ['Welcome to SoduWork', 'What do you do with SoduWork?', 'Set up this device'],
      hints: ['Start with what we should call you.', 'Pick the kinds of work you do. We’ll suggest starting points in new chats.', 'Choose a working folder and how unfinished requests are highlighted.'],
      name: 'What should we call you?', source: 'How did you hear about SoduWork? (Optional)',
      sources: ['Colleague', 'GitHub', 'Search', 'Community', 'Other'],
      uses: 'Main uses (choose any)', purposes: ['Software and testing', 'Office documents', 'Data analysis', 'Study and research', 'Other'],
      used: 'AI tools you have tried (optional)', tools: ['Codex', 'Claude Code', 'Cursor', 'Kimi', 'Other'],
      starters: ['Investigate a code issue', 'Draft a work document', 'Analyze a dataset', 'Plan some research', 'Break down a task'],
      prompts: ['Help me investigate a code issue. Start by listing the information needed to reproduce it.', 'Help me turn the material I provide into a clearly structured work document.', 'Help me check the quality of a dataset and summarize the main findings.', 'Outline a research plan with questions, sources, and a deliverable format.', 'Help me break down the task I’m about to describe into actionable steps.'],
      private: 'Your name updates your account nickname. Other answers stay on this device.',
      folder: 'Working folder', folderPick: 'Choose folder', folderDefault: 'Use the default working folder',
      remind: 'Unfinished request reminders', reminders: ['Off', 'Subtle', 'Prominent'],
      computer: 'Computer control', computerInfo: 'In a new chat, use the capability menu under Add and settings to enable it for that chat.',
      skip: 'Skip', back: 'Back', next: 'Continue', finish: 'Finish setup', edit: 'Personalization',
      progress: 'Setup progress', suggested: 'New chat suggestions', failure: 'Some settings could not be saved. Please try again.',
      folderFailure: 'Could not select the folder. Please try again.'
    },
    'ja-JP': {
      steps: ['呼び名', '用途', 'デバイス'],
      titles: ['SoduWork へようこそ', 'どんな作業に使いますか？', 'このデバイスを設定'],
      hints: ['まずは呼び名を教えてください。', 'よく行う作業を選ぶと、新しいチャットに提案が表示されます。', '作業フォルダーと未完了の依頼のリマインダーを選びます。'],
      name: '呼び名', source: 'SoduWork をどこで知りましたか？（任意）',
      sources: ['同僚', 'GitHub', '検索', 'コミュニティ', 'その他'],
      uses: '主な用途（複数選択可）', purposes: ['開発とテスト', '文書作成', 'データ分析', '学習と調査', 'その他'],
      used: '使ったことのある AI ツール（任意）', tools: ['Codex', 'Claude Code', 'Cursor', 'Kimi', 'その他'],
      starters: ['コードの問題を調べる', '文書の下書きを作る', 'データを分析する', '調査を計画する', '作業を分解する'],
      prompts: ['コードの問題を調べたいです。まず再現に必要な情報を挙げてください。', 'これから渡す資料を、構成の分かりやすい業務文書にまとめてください。', 'データの品質を確認し、主な結果をまとめてください。', '調査課題、資料の出典、成果物の形式を含む調査計画を作ってください。', 'これから説明する作業を、実行可能な手順に分けてください。'],
      private: '呼び名はアカウントの表示名に反映されます。他の回答はこのデバイスに保存されます。',
      folder: '作業フォルダー', folderPick: 'フォルダーを選択', folderDefault: '既定の作業フォルダーを使用',
      remind: '未完了の依頼のリマインダー', reminders: ['オフ', '控えめ', '強調'],
      computer: 'コンピューター操作', computerInfo: '新しいチャットの「追加と設定」にある機能メニューで、チャットごとに有効にできます。',
      skip: 'スキップ', back: '戻る', next: '次へ', finish: '設定を完了', edit: 'パーソナライズ',
      progress: '設定の進行状況', suggested: '新しいチャットの提案', failure: '一部の設定を保存できませんでした。もう一度お試しください。',
      folderFailure: 'フォルダーを選択できませんでした。もう一度お試しください。'
    },
    'ko-KR': {
      steps: ['이름', '활용 목적', '기기 설정'],
      titles: ['SoduWork에 오신 것을 환영합니다', '어떤 작업을 하시나요?', '이 기기 설정'],
      hints: ['어떻게 불러 드릴까요?', '자주 하는 작업을 선택하면 새 채팅에 제안이 표시됩니다.', '작업 폴더와 미완료 요청 알림 방식을 선택하세요.'],
      name: '표시 이름', source: 'SoduWork를 어디서 알게 되셨나요? (선택)',
      sources: ['동료 추천', 'GitHub', '검색', '커뮤니티', '기타'],
      uses: '주요 용도 (복수 선택)', purposes: ['개발 및 테스트', '문서 작성', '데이터 분석', '학습 및 조사', '기타'],
      used: '사용해 본 AI 도구 (선택)', tools: ['Codex', 'Claude Code', 'Cursor', 'Kimi', '기타'],
      starters: ['코드 문제 조사', '업무 문서 초안', '데이터 분석', '조사 계획 세우기', '작업 단계 나누기'],
      prompts: ['코드 문제를 조사하고 싶습니다. 먼저 재현에 필요한 정보를 알려 주세요.', '제공할 자료를 구조가 명확한 업무 문서로 정리해 주세요.', '데이터 품질을 점검하고 주요 결과를 요약해 주세요.', '질문, 자료 출처 및 결과물 형식을 담은 조사 계획을 작성해 주세요.', '설명할 작업을 실행 가능한 단계로 나누어 주세요.'],
      private: '표시 이름은 계정에 반영되며, 다른 답변은 이 기기에 저장됩니다.',
      folder: '작업 폴더', folderPick: '폴더 선택', folderDefault: '기본 작업 폴더 사용',
      remind: '미완료 요청 알림', reminders: ['끄기', '은은하게', '강조'],
      computer: '컴퓨터 제어', computerInfo: '새 채팅의 추가 및 설정에 있는 기능 메뉴에서 채팅별로 활성화할 수 있습니다.',
      skip: '건너뛰기', back: '이전', next: '계속', finish: '설정 완료', edit: '개인화',
      progress: '설정 진행률', suggested: '새 채팅 제안', failure: '일부 설정을 저장하지 못했습니다. 다시 시도하세요.',
      folderFailure: '폴더를 선택하지 못했습니다. 다시 시도하세요.'
    }
  };
  const copy = locale => strings[locale] || strings['zh-CN'];
  if (typeof module !== 'undefined' && module.exports) module.exports = copy;
  else global.SoduWorkFirstRunCopy = copy;
})(globalThis);
