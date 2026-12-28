# 领域规则包：系统底层、AI 推理框架与加速后端（`systems-ml-infra`）

> 适用场景：AI 推理引擎（如 vLLM）、GPU 算子（CUDA/ROCm/Triton/AITER）、量化（FP8/FP4/INT4）、分布式通信（TP/PP/EP/RDMA）、CUDA Graph 与 Buildkite 多硬件 CI。

## 1. 静默数值错误与硬件契约（Tier 1 最高优先级）

- **Dtype / Scale / Quantization 语义**：检查 FP8（如 E4M3 vs FNUZ 240/448 范围差异）、MXFP4/MXFP8、块级/通道级 Scale 形状与转置约定，确认无静默精度截断或未对齐步长（stride/contiguity）。
- **张量形状与动态维度**：检查 prefill / decode / chunked-prefill / ragged batch / padding / zero-token 边缘形状，确认不会出现越界读取、广播错位或除零。
- **CUDA Graph / HIP Graph 捕获兼容**：捕获路径中是否存在 Host-Device 隐式同步（`.item()`、`.cpu()`、`nonzero()`）、动态内存分配、依赖非静态张量地址的指针缓存。

## 2. 后端分发与多硬件可移植性（Tier 2）

- **能力探测与回退门控**：核查平台/架构判断（如 `gfx942`/`gfx950`/SM90/SM100）和环境变量门控，确保新后端开启时不会静默绕过目标算子，关闭或不支持的硬件上能安全回退。
- **公共抽象破坏跨后端**：修改共享 Helper、Attention/MoE 基类或 `torch.compile` custom op 签名时，检查是否同步适配所有后端（CUDA / ROCm / CPU / XPU）。
- **环境变量注册规范**：新增环境变量是否统一在配置入口注册、声明类型与默认值，而非在深层模块散落 `os.environ.get(...)`。

## 3. 分布式通信与并行一致性

- **集合通信死锁风险**：检查 TP / EP / DP 分支中条件执行 `all_reduce` / `all_gather` / `all_to_all` 时，所有 Rank 是否一定走入相同分支（例如某 Rank token 数为 0）。
- **内存与流同步（Stream Ordering）**：跨自定义通信库/自定义算子传递张量时，是否传递正确的 `current_stream` 并在异步拷贝完成后再释放或复用缓冲区。

## 4. Buildkite CI 与基准数据纪律

- **Buildkite 流水线与 Flaky 区分**：区分主门禁流水线（如 `buildkite/ci/...`）与辅助硬件流水线；对 Base 分支近期高频失败的 Job 标注 `疑似无关 (N/M on base)`，避免误判 PR 故障。
- **硬件验证覆盖**：触及某特定硬件后端（如 ROCm/MI300/MI355）的 Tier 1 文件，但 PR 仅在另一硬件或 Mock 环境下测试时，必须在报告中明确标出未在目标硬件实测的风险。
- **Benchmark 溯源**：性能提升宣称（TTFT / TPOT / Throughput / 显存占用）必须附带可追溯的硬件型号、模型、并行配置、精度和基准命令，否则一律标记 `[未验证]`。
