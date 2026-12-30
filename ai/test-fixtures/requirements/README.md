# DOC 解析样本

`login.doc` 为本项目自建 Word 97 二进制文档，内容只有以下三行，不含第三方需求、图片或宏：

```text
登录需求
密码至少8位
密码为空时禁止提交
```

开发时用 macOS `textutil -convert doc -encoding UTF-8` 从上述 UTF-8 文本生成。测试读取已保存的 DOC 文件；应用运行和测试均不调用 textutil、Office、LibreOffice 或 Python。
