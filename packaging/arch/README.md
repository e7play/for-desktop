# Arch Linux 包（预编译）

    cp ../../dist/e7-linux-x64-1.7.0.zip .     # 与 PKGBUILD 里的 sha256sums 一致（本地构建：见 docs/desktop-build.md）
    makepkg -f --nodeps                        # 预编译产物，跳过依赖解析；安装时 pacman 会检查 depends
    sudo pacman -U e7-desktop-1.7.0-2-x86_64.pkg.tar.zst

装到 /opt/e7-desktop，启动器 /usr/bin/e7（默认 E7_WEB_URL=https://e7.gg，可用环境变量覆盖）。
没有 Arch 机器时用容器打：docker run --rm -v "$PWD":/pkg -w /pkg archlinux:base bash -c 'pacman -Sy --noconfirm --needed base-devel unzip && useradd -m b && chown -R b /pkg && su b -c "makepkg -f --nodeps"'（把 --nodeops 改成 --nodeps）。
