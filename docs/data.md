# 合成资料字典

`fixtures/records.json` 是记录数组。`id` 全局唯一，`kind` 是类型，`links` 指向本资料集内的记录。身份按稳定ID判断，不能以名称替代。日期采用ISO 8601；带时区的时间按实际时刻比较。输入可继续新增，样例数量不是产品容量。

## 业务含义

- `uses`：stage现场、internal内部留存、public公开播映三种用途分别授权。
- `footage`：仅提供合成镜头时间表而非视频识别；可辨认成员由人工审核记录。
- `cast`：各校只能确认本校成员，实际登台另行签到，不从计划推定。
- `intervals`：时间区间左闭右开。存在可辨认成员且缺当前有效用途授权的区间不可公开。

## 记录与字段

- `school`：示例ID为 `school-a`；业务字段 `name`。
- `student`：示例ID为 `student-a`；业务字段 `name`。
- `program`：示例ID为 `program-a`；业务字段 `name`, `revision`, `durationSeconds`, `equipment`。
- `stage`：示例ID为 `stage-a`；业务字段 `equipment`。
- `slot`：示例ID为 `slot-a`；业务字段 `startsAt`, `until`, `type`。
- `consent`：示例ID为 `consent-a`；业务字段 `uses`, `startsAt`, `until`。
- `incoming-cast-change`：示例ID为 `substitution`；业务字段 `revision`。
- `footage`：示例ID为 `footage-a`；业务字段 `path`, `durationSeconds`, `sha256`。
- `edit-proposal`：示例ID为 `cut-a`；业务字段 `intervals`, `uses`。
- `incoming-consent-withdrawal`：示例ID为 `revoke-a`；业务字段 `use`, `effective`。

`incoming-`类型及申请、提议记录只是可提交的输入事实，不表示已受理、已签认或已执行。对事实的审核、权限控制和业务后果没有在联调程序里实现。

镜头资料是手工结构化记录，不要求视觉识别。school和student均为虚构ID。

`fixtures/actors.json` 的token只供本地演练。应用应从已验证身份取得权限，不能信任请求自行声明的角色。

身份中的 subjectId 表示该账号代表的业务主体：个人角色代表本人，企业或机构角色代表相应机构；志愿者及行李操作员代表其获授权站点。organisation 是所属机构，不代替个人、学校、采购组或站点的访问范围。账号的实际动作权限仍按其角色及业务关系判断。所有身份均为本地合成账号。
