# 主业务服务 API

主业务服务把学校报送、联排安排、现场演出与节目影像交付连起来，核心原则是**舞台上可演**与**影像可播**分开核实，一次授权不会被泛化到其他用途。所有人员、学校、学生、节目与播映接口均使用本地合成资料。

## 启动

```sh
# 协作方通道（可选；不配置时交付类接口返回 503 vendor_not_configured）
STATE_DIR=/tmp/vendor-state PORT=9090 npm run partners
# 主业务服务
STATE_DIR=/tmp/app-state VENDOR_URL=http://127.0.0.1:9090 PORT=8080 npm start
```

环境变量：`STATE_DIR`（业务状态目录，原子替换落盘）、`VENDOR_URL`（协作方基址）、`PORT`、`HOST`、`TAKEDOWN_SWEEP_MS`（到期下架自动轮询间隔，默认关闭）。首次启动把 `fixtures/records.json` 播种为业务状态，之后只读写状态目录，不回写 fixtures。

## 鉴权

除 `GET /health` 外所有接口要求 `Authorization: Bearer <token>`。token 来自 `fixtures/actors.json`，角色与主体在启动时加载，**请求不能自行声明角色**。时间敏感接口接受可选 `at`（请求体或查询串，ISO 8601），缺省取服务当前时刻，便于按时刻复核授权。

| 角色 | 主体 | 职责边界 |
| --- | --- | --- |
| `school` | 学校 | 报送节目、只代表本校确认名单与场次 |
| `coordinator` | 承办方 | 场地、场次、排期、镜头登记、总览查询 |
| `guardian` | 学生本人 | 仅管理自己孩子的授权与撤回，只看自己孩子信息 |
| `stage` | 舞台 | 记录实际登台者与未登台原因 |
| `editor` | 学校 | 提交剪辑片段与引用区间 |
| `authorizer` | 承办方 | 逐用途决定可发布范围、平台交付与下架 |

## 端点

### 身份与基础
- `GET /api/me` 当前账号角色与主体。
- `GET /api/schools` 学校与本校学生。
- `GET /api/programs`、`GET /api/programs/{id}` 节目视图，含按校签认与现场可演核算。
- `GET /api/programs/{id}/eligibility` 节目可演性与各场次确认状态。

### 报送与名单
- `POST /api/programs` 报送节目版本（name、durationSeconds、equipment、cast）。
- `POST /api/programs/{id}/roster-confirmations` 学校确认本校成员；老师只能代表本校，联合节目需各校各自签认后 `rosterComplete` 才为真。

### 替演
- `POST /api/cast-changes` 提交替演（programId、outStudentId、inStudentId），仅当事校可提交。
- `POST /api/cast-changes/{id}/confirmations` 出入双方学校各自签认，两校齐备后才生效：版本号递增、名单替换、旧签认作废、未演出场次回到待确认。替演不能让一所学校替另一所确认。
- `GET /api/cast-changes`。

### 场地与场次
- `POST /api/stages`、`POST /api/slots`、`GET /api/slots`。
- `POST /api/assignments` 排期，检测舞台冲突、学生时间冲突、设备不足，冲突返回 409 及明细。
- `POST /api/assignments/{id}/confirmations` 学校确认场次。
- `POST /api/slots/{id}/adjustments` 调整已确认场次：返回受影响节目，旧签认作废需重新确认，并复核设备与冲突。

### 家长授权
- `POST /api/consents` 按学生、节目、用途（stage/internal/public）与时间窗口授权。
- `GET /api/consents`（监护人仅见本人；授权员/统筹可全量）。
- `POST /api/consents/withdrawals` 撤回某用途。已确认未来演出中、授权仍有效的 `stage` 参与受保护（409 stage_participation_protected），不能为取得播映许可而取消现场参与；撤回 `public` 不影响 `stage`。

### 现场
- `POST /api/slots/{id}/appearances` 记录实际登台（performed/absent，缺席必须给原因）；performed 须持有效 stage 授权。
- `GET /api/slots/{id}/appearances` 实际出演名单。影像以实际演出记录为依据，不沿用计划名单。

### 镜头与剪辑
- `POST /api/footage`、`GET /api/footage`、`DELETE /api/footage/{id}`（被引用时拒绝删除，避免有效引用断链）。
- `POST /api/proposals` 剪辑提交（footageId、intervals、uses）；区间左闭右开、不可越界或重叠，画面中可辨认者必须实际登台。
- `GET /api/proposals`、`GET /api/proposals/{id}`，视图按当前时刻逐用途给出 `perUseCurrent` 授权核算。
- `POST /api/proposals/{id}/decisions` 授权员逐用途决定；存在可辨认成员且缺当前有效用途授权的用途被拒，其余用途可独立获准，每个获准用途生成独立发布载体。

### 发布与下架
- `GET /api/releases`、`GET /api/releases/{id}`：含 `gateOpen`、交付与公开状态、下架跟踪。
- `POST /api/releases/{id}/deliveries`：向 screening 交付，幂等键先落盘后发送；重复上传同键同体只产生一条外部指令，同键异体冲突。
- `POST /api/releases/{id}/sync`：回查平台。延迟确认与晚到的 published 回执不能让已撤回片段重新公开，转下架。
- `POST /api/takedowns/process`、`GET /api/takedowns`：处理下架队列并跟踪外部是否 offline。

### 查询
- `GET /api/overview`（承办方）：节目、场次、待补确认、发布载体与下架队列一屏汇总。
- `GET /api/guardian/me`（监护人）：仅自己孩子的授权、有效用途、出席与含本人可辨认画面的片段。
- `GET /api/students/{id}`：按关系范围访问，监护人只能查本人、学校只能查本校。

## 关键不变量

- 授权按 `学生 × 节目 × 用途 × 时间窗口` 核算，左闭右开；撤回只关闭对应用途，不影响其他用途与独立许可的内部留存。
- 撤回公开用途后：含该学生可辨认画面的公开片段停止新发布（闸门关闭），已发布进入下架跟踪；不含该学生的片段与内部留存继续可用。
- 一个原片可被多个集锦引用，发布载体各自独立跟踪；删除素材不允许令仍有效的引用断裂。
- 错误以 `{error, details?}` 返回，4xx 为可判定的业务拒绝，503 表示协作方未配置或不可达（此时应稍后用同一幂等键回查，而非假定失败或成功）。
