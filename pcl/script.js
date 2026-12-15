(function () {
  "use strict";

  // 密码 -> 下载项。文件名通过 download 属性保留原始名称。
  var LIBRARY = {
    "123456pcl": [
      {
        name: "Plain Craft Launcher 2.exe",
        desc: "PCL 启动器主程序",
        size: "5.5 MB",
        type: "exe",
        href: "downloads/pcl-launcher.exe",
        download: "Plain Craft Launcher 2.exe"
      }
    ],
    "kkkkkk": [
      {
        name: "26.2-Fabric 0.19.3.zip",
        desc: "Minecraft 26.2 · Fabric 0.19.3 整合包",
        size: "25.1 MB",
        type: "zip",
        href: "downloads/fabric-26.2-0.19.3.zip",
        download: "26.2-Fabric 0.19.3.zip"
      },
      {
        name: "Plain Craft Launcher 2.exe",
        desc: "PCL 经常玩 · 启动器",
        size: "5.5 MB",
        type: "exe",
        href: "downloads/pcl-launcher-often.exe",
        download: "Plain Craft Launcher 2.exe"
      }
    ]
  };

  var form = document.getElementById("pwForm");
  var input = document.getElementById("pwInput");
  var inputShell = document.getElementById("inputShell");
  var error = document.getElementById("error");
  var eyeBtn = document.getElementById("eyeBtn");
  var results = document.getElementById("results");
  var fileList = document.getElementById("fileList");
  var resetBtn = document.getElementById("resetBtn");

  var DOWNLOAD_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/></svg>';

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
    inputShell.classList.remove("shake");
    void inputShell.offsetWidth;
    inputShell.classList.add("shake");
  }

  function clearError() {
    error.hidden = true;
    inputShell.classList.remove("shake");
  }

  function render(items) {
    fileList.innerHTML = items
      .map(function (item, index) {
        var ext = item.type === "exe" ? "EXE" : "ZIP";
        return (
          '<article class="file-card" style="animation-delay:' +
          index * 70 +
          'ms">' +
          '<div class="file-icon ' + escapeHtml(item.type) + '">' + ext + "</div>" +
          '<div class="file-info">' +
          '<span class="file-name">' + escapeHtml(item.name) + "</span>" +
          '<span class="file-desc">' + escapeHtml(item.desc) + "</span>" +
          '<span class="file-size">' + escapeHtml(item.size) + "</span>" +
          "</div>" +
          '<a class="download-btn" href="' + escapeHtml(item.href) + '"' +
          ' download="' + escapeHtml(item.download) + '">' +
          DOWNLOAD_ICON + "<span>下载</span></a>" +
          "</article>"
        );
      })
      .join("");
    results.hidden = false;
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var password = input.value.trim();
    clearError();

    if (Object.prototype.hasOwnProperty.call(LIBRARY, password)) {
      render(LIBRARY[password]);
      input.value = "";
      results.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else {
      showError("密码错误，请重试");
      input.focus();
      input.select();
    }
  });

  input.addEventListener("input", clearError);

  eyeBtn.addEventListener("click", function () {
    var isPassword = input.type === "password";
    input.type = isPassword ? "text" : "password";
    eyeBtn.setAttribute("aria-label", isPassword ? "隐藏密码" : "显示密码");
  });

  resetBtn.addEventListener("click", function () {
    results.hidden = true;
    fileList.innerHTML = "";
    clearError();
    input.value = "";
    input.focus();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
})();
