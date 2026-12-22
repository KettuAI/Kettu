import { describe, expect, it, vi } from 'vitest'
import { linuxMounts, listPlaces, macMounts } from './host-places'
import { DRIVE_WAIT_MS } from './path-completion'

const LINUX = String.raw`22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw
23 22 0:21 / /proc rw,nosuid shared:12 - proc proc rw
24 22 0:22 / /sys rw,nosuid shared:7 - sysfs sysfs rw
25 22 0:5 / /dev rw,nosuid shared:2 - devtmpfs udev rw
26 22 0:24 / /run rw,nosuid shared:5 - tmpfs tmpfs rw
27 22 8:1 / /boot/efi rw,relatime shared:30 - vfat /dev/sda1 rw
28 22 8:3 / /home rw,relatime shared:31 - ext4 /dev/sda3 rw
29 22 8:4 / /var rw,relatime shared:32 - ext4 /dev/sda4 rw
30 22 7:0 / /snap/core22/1 ro,nodev shared:33 - squashfs /dev/loop0 ro
31 22 0:40 / /var/lib/docker/overlay2/x/merged rw - overlay overlay rw
32 22 8:17 / /mnt/data rw,relatime shared:34 - ext4 /dev/sdb1 rw
33 22 8:33 / /mnt/My\040Disk\134x rw,relatime - xfs /dev/sdc1 rw
34 22 8:49 / /media/备份 rw,relatime shared:35 master:2 - fuseblk /dev/sdd1 rw
35 26 8:65 / /run/media/me/USB rw,nosuid shared:36 - exfat /dev/sde1 rw
36 22 0:50 / /mnt/nas rw,relatime shared:37 - nfs4 nas:/export rw
37 22 0:51 / /mnt/server rw,nosuid - fuse.sshfs me@server:/srv rw
38 26 0:52 / /run/user/1000/gvfs rw,nosuid - fuse.gvfsd-fuse gvfsd-fuse rw
39 22 0:53 / /mnt/auto rw,relatime - autofs systemd-1 rw
40 22 8:17 / /srv/data-again rw,relatime shared:34 - ext4 /dev/sdb1 rw
41 22 8:81 / /mnt/covered rw,relatime - ext4 /dev/sdf1 rw
42 41 0:60 / /mnt/covered rw,relatime - tmpfs tmpfs rw
43 22 0:61 / /var/lib/lxcfs rw - fuse.lxcfs lxcfs rw
garbage
`

const MAC = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)
/dev/disk7s1 on /Volumes/Data (apfs, local, journaled)
/dev/disk8s1 on /Volumes/备份 on (old) (apfs, local, journaled)
//me@nas/team on /Volumes/team (smbfs, nodev, nosuid, mounted by me)
/dev/disk9s1 on /Volumes/Hidden (apfs, local, nobrowse)
/dev/disk9s2 on /Volumes/.timemachine/x/1.backup (apfs, local)
`

describe('linuxMounts', () => {
  it('keeps data disks and leaves out system partitions and virtual file systems', () => {
    expect(linuxMounts(LINUX)).toEqual([
      { path: '/mnt/data', shared: false },
      { path: '/mnt/My Disk\\x', shared: false },
      { path: '/media/备份', shared: false },
      { path: '/run/media/me/USB', shared: false },
      { path: '/mnt/nas', shared: true },
      { path: '/mnt/server', shared: true },
    ])
    expect(linuxMounts('')).toEqual([])
  })
})

describe('macMounts', () => {
  it('keeps what Finder shows under /Volumes', () => {
    expect(macMounts(MAC)).toEqual(['/Volumes/Data', '/Volumes/备份 on (old)', '/Volumes/team'])
  })
})

describe('listPlaces', () => {
  it('names only the disks the user can get to, without touching a shared one', async () => {
    const isFolder = vi.fn(async (target: string) => target !== '/media/备份')
    const canEnter = vi.fn(async () => true)
    const places = await listPlaces('linux', '/home/me', {
      readMountInfo: async () => LINUX,
      isFolder,
      canEnter,
    })
    expect(places.home).toBe('/home/me')
    expect(places.volumes.map((volume) => volume.name)).toEqual([
      'data',
      'My Disk\\x',
      'USB',
      'nas',
      'server',
    ])
    expect(isFolder).not.toHaveBeenCalledWith('/mnt/nas')
    expect(canEnter).toHaveBeenCalledWith('/mnt')

    const shut = await listPlaces('linux', '/home/me', {
      readMountInfo: async () => LINUX,
      isFolder: async () => false,
      canEnter: async () => false,
    })
    expect(shut.volumes).toEqual([])
  })

  it('tells two disks of one name apart by their paths, and leaves out the home folder', async () => {
    const table = [
      '1 0 8:1 / /mnt/a/data rw - ext4 /dev/a rw',
      '2 0 8:2 / /srv/data rw - ext4 /dev/b rw',
      '3 0 8:3 / /data/me rw - ext4 /dev/c rw',
    ].join('\n')
    const { volumes } = await listPlaces('linux', '/data/me', {
      readMountInfo: async () => table,
      isFolder: async () => true,
    })
    expect(volumes).toEqual([
      { name: '/mnt/a/data', path: '/mnt/a/data' },
      { name: '/srv/data', path: '/srv/data' },
    ])
  })

  it('answers without a disk that does not, and without any when the table cannot be read', async () => {
    vi.useFakeTimers()
    try {
      const listed = listPlaces('linux', '/home/me', {
        readMountInfo: async () => LINUX,
        isFolder: (target) =>
          target === '/mnt/data' ? new Promise(() => {}) : Promise.resolve(target.includes('USB')),
        canEnter: async () => false,
      })
      await vi.advanceTimersByTimeAsync(DRIVE_WAIT_MS)
      expect((await listed).volumes).toEqual([{ name: 'USB', path: '/run/media/me/USB' }])

      const stuck = listPlaces('darwin', '/Users/me', {
        readMacMounts: () => new Promise(() => {}),
      })
      await vi.advanceTimersByTimeAsync(DRIVE_WAIT_MS)
      expect(await stuck).toEqual({ home: '/Users/me', volumes: [] })
    } finally {
      vi.useRealTimers()
    }
    await expect(
      listPlaces('linux', '/home/me', { readMountInfo: () => Promise.reject(new Error('no')) }),
    ).resolves.toEqual({ home: '/home/me', volumes: [] })
  })

  it("lists a Windows host's drives", async () => {
    await expect(
      listPlaces('win32', 'C:\\Users\\me', { drives: async () => ['C:\\', 'D:\\'] }),
    ).resolves.toEqual({
      home: 'C:\\Users\\me',
      volumes: [
        { name: 'C:', path: 'C:\\' },
        { name: 'D:', path: 'D:\\' },
      ],
    })
  })
})
