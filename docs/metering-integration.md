# 在 cpa-gate 显示个人用量

安装 [Token Metering](https://gitlab.soraharu.com/XiaoXi/cpa-plugin-metering) 后，用户可查看自己全部或单个 API Key 的 Token 用量和参考费用。以下示例假设 CPA 和 cpa-gate 在同一 Docker 私有网络，CPA 服务名为 `cpa`。

## 1. 配置两个容器

分别运行三次 `openssl rand -hex 32`，将三个不同的结果保存到 Compose 的 `.env` 中，变量名依次为 `CPA_METER_ADMIN_TOKEN`、`CPA_METER_GATE_TOKEN`、`CPA_METER_HMAC_KEY`。不要提交密钥，也不要在重启时重新生成。

将以下内容合并到现有 Compose 配置，保留原有管理密钥、登录和网络设置：

```yaml
services:
  cpa:
    environment:
      CPA_METER_ADMIN_TOKEN: ${CPA_METER_ADMIN_TOKEN:?required}
      CPA_METER_GATE_TOKEN: ${CPA_METER_GATE_TOKEN:?required}
      CPA_METER_HMAC_KEY: ${CPA_METER_HMAC_KEY:?required}
    volumes:
      - ./metering-data:/var/lib/cpa-metering
  cpa-gate:
    environment:
      CPA_MANAGEMENT_URL: http://cpa:8317
      METERING_SERVICE_TOKEN: ${CPA_METER_GATE_TOKEN:?required}
      METERING_HMAC_KEY: ${CPA_METER_HMAC_KEY:?required}
```

确保 CPA 能写入数据目录。计量管理员令牌只给 CPA，**不要将 `8321` 映射到公网**。

## 2. 配置并安装插件

将以下内容合并到 CPA 配置，重新创建两个容器，再到 CPAMC 插件商店安装并启用 `metering`。

```yaml
plugins:
  enabled: true
  store-sources:
    - https://cpa.registry.soraharu.com/registry.json
  configs:
    metering:
      enabled: true
      data_dir: /var/lib/cpa-metering
      listen: 0.0.0.0:8321
```

## 3. 验证

用门户签发的 Key 发起一次模型请求，刷新门户，在「个人用量」中切换全部密钥和单个密钥。

- **自动检测（默认示例）**：不填 `METERING_URL`，Gate 检测到插件生效后才显示用量。检测缓存 30 秒。示例中自动连接 `http://cpa:8321`。
- **手动指定**：若插件使用其他主机、协议、端口或反代路径，在 Gate 的 `environment` 中加 `METERING_URL: http://cpa:8321` 并换成实际地址，不带 `/api`。此方式跳过检测，仍需两项服务凭据。跨不可信网络请使用 HTTPS。
- **关闭**：移除 Gate 的三个 `METERING_*` 变量，重新创建 Gate 容器。
