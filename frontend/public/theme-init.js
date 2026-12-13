(function () {
  try {
    var mode = localStorage.getItem("labops.theme") || "dark";
    var isDark =
      mode === "dark" ||
      (mode === "system" &&
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", isDark);
    document.documentElement.style.colorScheme = isDark ? "dark" : "light";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isDark ? "#020617" : "#e2e8f0");
  } catch (_err) {
    // Ignore storage access errors
  }
})();
