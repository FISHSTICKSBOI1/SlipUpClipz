import unittest

try:
    from .server_temp_outputs import (
        CUDA_FAILURE_MESSAGE,
        GPU_OUT_OF_MEMORY_MESSAGE,
        NO_CUDA_DEVICE_MESSAGE,
        UNSUPPORTED_GPU_MESSAGE,
        classify_cuda_error,
    )
except ImportError:
    from server_temp_outputs import (
        CUDA_FAILURE_MESSAGE,
        GPU_OUT_OF_MEMORY_MESSAGE,
        NO_CUDA_DEVICE_MESSAGE,
        UNSUPPORTED_GPU_MESSAGE,
        classify_cuda_error,
    )


class HardwareErrorTests(unittest.TestCase):
    def test_no_cuda_device(self):
        self.assertEqual(classify_cuda_error(RuntimeError("No CUDA GPUs are available")),
                         NO_CUDA_DEVICE_MESSAGE)

    def test_unsupported_gpu(self):
        for detail in ("CUDA: no kernel image is available", "BF16 is not supported",
                       "CUDA compute capability 7.5"):
            with self.subTest(detail=detail):
                self.assertEqual(classify_cuda_error(RuntimeError(detail)), UNSUPPORTED_GPU_MESSAGE)

    def test_actual_cuda_oom(self):
        class MockCudaOOM(RuntimeError):
            pass

        self.assertEqual(classify_cuda_error(MockCudaOOM("allocation failed"), oom_type=MockCudaOOM),
                         GPU_OUT_OF_MEMORY_MESSAGE)
        self.assertEqual(classify_cuda_error(RuntimeError("CUDA error: out of memory")),
                         GPU_OUT_OF_MEMORY_MESSAGE)

    def test_generic_cuda_error(self):
        self.assertEqual(classify_cuda_error(RuntimeError("CUDA error: illegal memory access")),
                         CUDA_FAILURE_MESSAGE)

    def test_unrelated_errors_are_not_gpu_oom(self):
        self.assertIsNone(classify_cuda_error(RuntimeError("CPU out of memory")))
        self.assertIsNone(classify_cuda_error(FileNotFoundError("model file is missing")))
