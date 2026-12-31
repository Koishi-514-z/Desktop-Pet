//! 一个进程和它启动的所有子进程（Windows 的 Job Object）：进程崩溃或被强制结束后，找出并结束它留下的子进程。
//!
//! 子进程（以及子进程的子进程）启动时自动归入同一个 Job，父进程不在了也能找到它们；
//! 按父子关系查找（如 taskkill /T）做不到这一点。
//!
//! 没有使用「Job 关闭时全部结束」（KILL_ON_JOB_CLOSE）：什么时候结束由调用方决定，
//! 正常退出时不影响子进程替用户打开、还在使用的程序。其他系统上没有对应的机制，什么都不做

use std::{io, process::Child, time::Duration};

#[cfg(windows)]
mod imp {
  use super::*;
  use std::{os::windows::io::AsRawHandle, ptr, thread, time::Instant};

  use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::JobObjects::{
      AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
      QueryInformationJobObject, SetInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    },
  };

  pub struct Job(HANDLE);

  // 句柄可以在任意线程中使用
  unsafe impl Send for Job {}

  impl Job {
    /// 创建一个 Job 并放入这个进程，它之后启动的子进程都归入其中。要在进程启动后马上调用
    pub fn containing(child: &Child) -> io::Result<Self> {
      // SAFETY: 参数都可以为空；句柄由 Job 持有，Drop 时关闭
      let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
      if handle.is_null() {
        return Err(io::Error::last_os_error());
      }
      let job = Self(handle);

      // 允许子进程主动脱离（CREATE_BREAKAWAY_FROM_JOB）：不允许时，这样启动进程的程序会直接失败
      let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
      // SAFETY: 指针与大小对应同一个结构体
      let limited = unsafe {
        SetInformationJobObject(
          job.0,
          JobObjectExtendedLimitInformation,
          ptr::from_ref(&limits).cast(),
          size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
      };
      if limited == 0 {
        return Err(io::Error::last_os_error());
      }

      // SAFETY: 两个句柄在调用期间都有效
      if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
      }
      Ok(job)
    }

    /// 还在运行的进程数
    fn active(&self) -> u32 {
      let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
      // SAFETY: 指针与大小对应同一个结构体
      let queried = unsafe {
        QueryInformationJobObject(
          self.0,
          JobObjectBasicAccountingInformation,
          ptr::from_mut(&mut info).cast(),
          size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
          ptr::null_mut(),
        )
      };
      if queried == 0 { 0 } else { info.ActiveProcesses }
    }

    /// 等其中的进程自己退出，grace 之后还在运行的全部结束；返回结束了几个
    pub fn finish(&self, grace: Duration) -> u32 {
      let deadline = Instant::now() + grace;
      loop {
        let active = self.active();
        if active == 0 {
          return 0;
        }
        if Instant::now() >= deadline {
          // SAFETY: 句柄有效
          unsafe { TerminateJobObject(self.0, 1) };
          return active;
        }
        thread::sleep(Duration::from_millis(50));
      }
    }
  }

  impl Drop for Job {
    fn drop(&mut self) {
      // SAFETY: 句柄由 containing 创建，只在这里关闭一次
      unsafe { CloseHandle(self.0) };
    }
  }
}

#[cfg(not(windows))]
mod imp {
  use super::*;

  pub struct Job;

  impl Job {
    pub fn containing(_child: &Child) -> io::Result<Self> {
      Ok(Self)
    }

    pub fn finish(&self, _grace: Duration) -> u32 {
      0
    }
  }
}

pub use imp::Job;
