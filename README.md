# 学生联合展演的替演确认与播映许可 · 联调资料

本项目收录学生联合展演的替演确认与播映许可所需的合成业务资料，以及可在本机启动的协作方 HTTP 通道。所有机构、人员、权利、资金和设备编号均为合成数据。文件及接口约定见 [资料字典](docs/data.md) 和 [协作方协议](docs/partners.md)。

## 环境与运行

运行时为 Node.js 22.23.4，使用标准库，没有第三方 npm 依赖。`package-lock.json` 固定依赖清单。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
STATE_DIR=/tmp/school-performance-release-state PORT=9090 npm run partners
```

`npm run build` 对现有联调程序及主业务源码进行语法检查。`npm test` 既检查资料引用、文件摘要及协作方接单协议（响应丢失后的查询和重启保存），也通过 `test/` 下的领域工作流与 HTTP 集成测试验证主业务规则：报送与分校签认、替演重置、排期冲突与改期重签、授权用途/时效与撤回后果、实际登台核算、剪辑逐用途授权、平台交付幂等与晚到回执不复活、下架跟踪、角色边界与重启持久化。

启动后 `GET /health` 可查看通道列表。`PORT`、`HOST`、`STATE_DIR` 分别设置监听端口、地址和持久资料位置。默认状态在 `/tmp/vendor-state`，并行运行时为各实例选择不同端口与状态目录。不要把业务状态写回 fixtures。

## 主业务服务

```sh
STATE_DIR=/tmp/app-state VENDOR_URL=http://127.0.0.1:9090 PORT=8080 npm start
```

主业务服务（`src/`）把学校报送、联排排期、现场演出与影像交付连起来，舞台可演与影像可播分开核实。接口、角色与不变量见 [主业务 API](docs/api.md)。`VENDOR_URL` 指向协作方通道；不配置时交付类接口返回 503，其余业务规则仍可完整演练。业务状态以原子替换写入 `STATE_DIR/app-state.json`，重启后恢复；`TAKEDOWN_SWEEP_MS` 可开启到期下架的自动轮询。

## 容器

```sh
docker build -t school-performance-release:local .
docker run --rm school-performance-release:local npm test
docker run --rm -p 9090:9090 -v school-performance-release-state:/state -e STATE_DIR=/state school-performance-release:local
```

镜像基于固定摘要的 Node.js Linux 运行时。`support/` 是协作方协议服务及其自检，`fixtures/` 是输入资料和合成身份，`files/` 保存被引用文件。容器默认只启动协作方通道。主业务的接口、存储和启动入口以应用实现后补充的说明为准。

镜头资料是手工结构化记录，不要求视觉识别。school和student均为虚构ID。
