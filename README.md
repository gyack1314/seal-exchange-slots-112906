# 签封标签的重用占位与换锁回执

lock serial 稳定，short 可冲突。armed 是命令，latched 代表闭锁实测，mounted 代表真实挂入，returned 代表库存物理收回。 A 可在两个物理位重叠换锁，B 只有一个。换下的锁 R 直到 returned 才退出占用清单。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
