<div align="center">

<img src="web/public/favicon.svg" alt="LB WEB Logo" width="56" height="56" />

# LB WEB

![Python](https://img.shields.io/badge/Python-3.11+-3776AB?style=flat-square&logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?style=flat-square&logo=fastapi&logoColor=white)
![React](https://img.shields.io/badge/React-18.3-61DAFB?style=flat-square&logo=react&logoColor=black)
![Ant Design](https://img.shields.io/badge/Ant%20Design-6.7-1677FF?style=flat-square&logo=antdesign&logoColor=white)
![Engines](https://img.shields.io/badge/Engines-HAProxy%20%7C%20Nginx%20%7C%20Keepalived-4B5563?style=flat-square)
![Prometheus](https://img.shields.io/badge/Prometheus-%2Fmetrics-E6522C?style=flat-square&logo=prometheus&logoColor=white)
![GitHub Release](https://img.shields.io/github/v/release/caijintian/LB-WEB?style=flat-square&color=1f6feb)
![GitHub Last Commit](https://img.shields.io/github/last-commit/caijintian/LB-WEB?style=flat-square)
![GitHub Stars](https://img.shields.io/github/stars/caijintian/LB-WEB?style=flat-square)

</div>

用来管存量 Linux 主机上 HAProxy、Nginx（包括 OpenResty / Tengine 和源码编译路径）以及 Keepalived 的 Web 控制台。走 SSH/SFTP 无代理模式，不用在业务机上装 Agent。

后端是 FastAPI + SQLAlchemy + Paramiko + APScheduler，前端是 React 18 + TypeScript + Vite + Ant Design。

## 为什么做这个

线上几组 HAProxy/Nginx + Keepalived 每次加监听、切后端权重、换证书、看 VIP 在哪台机上都得登机器改配置、跑 `-t`、再 reload，挺烦的。这个工具就是把这些动作做成界面操作，接入主机后自己扫配置路径和 VIP 状态，改完先在备机检验语法再重载，失败就回滚。

## 截图

登录界面：

![登录界面](docs/images/login.png)

流量与端口监控（带宽、并发、CPS、QPS、状态码与耗时趋势）：

![流量与端口监控](docs/images/monitor.png)

实例与 Keepalived VIP 主备状态：

![实例与 VIP 状态管理](docs/images/nodes-vip.png)

监听管理（L4 TCP / L7 HTTP / HTTPS，支持 IP 访问控制与端口冲突校验）：

![监听管理控制台](docs/images/listeners.png)

链路拓扑（节点 -> 监听器 -> 后端组 -> 后端成员）：

![流量链路拓扑](docs/images/topology.png)

配置文件比对与发布快照回滚（HAProxy / Keepalived）：

![配置文件比对与回滚](docs/images/config-diff.png)

## 主要功能

- **自动扫环境**：通过 `/proc/<pid>/exe`、`systemctl cat` 和常见路径找 HAProxy、Nginx、Keepalived 二进制和配置文件，不用手填路径和主备角色。
- **解析存量配置**：接入后把已有的 `haproxy.cfg`、`nginx.conf`、`conf.d/*.conf`、`stream/*.conf` 解析进监听和后端组列表。
- **改前预检与回滚**：先校验（`haproxy -c -f` / `nginx -t`）再 reload，备机失败就自动恢复旧配置；创建/编辑监听自动校验端口冲突。
- **访问控制（ACL）**：支持监听级 IP 黑白名单策略配置与实时同步下发。
- **调权与探活**：HAProxy 走 Unix Socket 直接改 `READY`/`DRAIN`/`MAINT` 和权重；Nginx 改写 upstream 片段后热重载并做 TCP 探活测延迟。
- **SSL 证书**：支持上传、PEM 导入或自签，HAProxy 自动拼成 `combined.pem`，Nginx 拆成 `fullchain.pem` 和 `privkey.pem` 分发重载。
- **监控与审计**：自带 `/metrics` 给 Prometheus / 夜莺抓；控制台看带宽、连接数、QPS、日志过滤、操作记录和 CSV 导出。
- **权限**：支持多用户、角色权限矩阵以及按实例/分组授权。

## 部署

### 1. Linux 单文件二进制（amd64 / arm64）

```bash
ARCH=$(uname -m | sed -e 's/x86_64/amd64/' -e 's/aarch64/arm64/')
curl -LO "https://github.com/caijintian/LB-WEB/releases/latest/download/openlb-linux-${ARCH}.tar.gz"
tar -xzf "openlb-linux-${ARCH}.tar.gz"
cd "openlb-linux-${ARCH}"

cp .env.example .env
# 生产环境记得改 .env 里的 MASTER_KEY、JWT_SECRET 和管理员密码
chmod +x ./openlb
./openlb --host 0.0.0.0 --port 8060
```

也可以加 `--data-dir /opt/openlb/data --env-file /opt/openlb/.env` 指定目录。

用 systemd 常驻：

```bash
sudo mkdir -p /opt/openlb/data
sudo cp openlb .env.example openlb.service /opt/openlb/
sudo cp /opt/openlb/.env.example /opt/openlb/.env
sudo cp /opt/openlb/openlb.service /etc/systemd/system/openlb.service
sudo systemctl daemon-reload
sudo systemctl enable --now openlb
sudo systemctl status openlb --no-pager
```

自己打包二进制：

```bash
bash scripts/build_linux_binary.sh
```

### 2. Docker Compose

```bash
git clone git@github.com:caijintian/LB-WEB.git
cd LB-WEB
cp .env.example .env
docker compose up -d --build
```

默认访问 `http://<SERVER_IP>:8060`，初始账号密码是 `admin` / `admin`（如未在 `.env` 里改过）。

### 3. 跑测试

```bash
cd backend
pytest -v
```

## 环境变量（`.env.example`）

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `OPENLB_PORT` | `8060` | Web 和 API 监听端口 |
| `MASTER_KEY` | 示例值 | 加密保存 SSH 凭据、证书私钥和 VRRP 密码 |
| `JWT_SECRET` | 示例值 | 登录 JWT 密钥 |
| `JWT_EXPIRE_MINUTES` | `720` | Token 过期时间（分钟） |
| `ADMIN_USERNAME` | `admin` | 首次启动创建的管理员用户名 |
| `ADMIN_PASSWORD` | `admin` | 首次启动创建的管理员密码 |
| `DATABASE_URL` | 空（用 SQLite） | 可选 PostgreSQL 连接串 |

## Prometheus / 夜莺抓取

免鉴权抓取地址：`http://<OPENLB_HOST>:8060/metrics`（或 `/api/metrics/prometheus`）。

```yaml
scrape_configs:
  - job_name: openlb-control-plane
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ["<OPENLB_HOST>:8060"]
```

常用告警规则示例：

```promql
# VIP 漂移接管
openlb_cluster_vip_failover_active == 1

# VIP 未挂到任何在线节点
openlb_cluster_vip_active == 0

# 后端组全挂
openlb_pool_health_ratio == 0 and openlb_pool_servers_total > 0

# 后端成员探活失败
openlb_backend_server_up == 0 and openlb_backend_server_ready == 1

# 节点离线或超过 120s 没采到
openlb_node_up == 0 or (time() - openlb_node_last_probe_timestamp_seconds > 120)

# SSL 证书剩余不到 30 天
openlb_ssl_cert_expiring_soon == 1
```

## 目录

```text
LB-WEB/
├── backend/
│   ├── app/
│   │   ├── main.py              # FastAPI 入口、静态文件、/metrics
│   │   ├── config.py            # 配置项
│   │   ├── database.py          # SQLAlchemy 与表迁移
│   │   ├── models.py            # 数据模型
│   │   ├── schemas.py           # 请求校验
│   │   ├── security.py          # JWT 与权限控制
│   │   ├── routers/             # API 路由
│   │   └── services/            # SSH 驱动、配置解析渲染、采样与指标导出
│   ├── openlb_cli.py            # 单文件入口
│   └── tests/
├── web/                         # React + Vite + AntD 前端
├── scripts/                     # 二进制打包脚本与 systemd unit
├── .github/workflows/release.yml
├── docs/images/
├── Dockerfile
├── docker-compose.yaml
└── .env.example
```
