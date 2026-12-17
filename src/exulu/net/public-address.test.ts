import { BlockedAddressError, isPublicAddress, resolvePublicAddress } from "./public-address";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "10.0.0.1", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "100.64.0.1", "192.0.0.1", "192.0.2.1", "198.18.0.1",
    "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255", "::1", "::",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "64:ff9b::7f00:1", "2001:db8::1", "not-an-ip",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
    "allows %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe("resolvePublicAddress", () => {
  it("returns the address of a host with one public answer", async () => {
    const lookup = jest.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    await expect(resolvePublicAddress("example.com", lookup)).resolves.toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("refuses a host when any answer is not public", async () => {
    const lookup = jest.fn().mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    await expect(resolvePublicAddress("mixed.example", lookup)).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("checks an IP literal without a lookup", async () => {
    const lookup = jest.fn();
    await expect(resolvePublicAddress("8.8.8.8", lookup)).resolves.toEqual({ address: "8.8.8.8", family: 4 });
    await expect(resolvePublicAddress("169.254.169.254", lookup)).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(resolvePublicAddress("[::1]", lookup)).rejects.toBeInstanceOf(BlockedAddressError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses localhost", async () => {
    const lookup = jest.fn().mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await expect(resolvePublicAddress("localhost", lookup)).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("reports a failed lookup in plain words without resolver detail", async () => {
    const lookup = jest.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND secret.internal"));
    const error = await resolvePublicAddress("nope.example", lookup).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(BlockedAddressError);
    expect(error.message).toBe("The address of this page could not be found.");
  });

  it("refuses an empty answer", async () => {
    const lookup = jest.fn().mockResolvedValue([]);
    await expect(resolvePublicAddress("empty.example", lookup)).rejects.toThrow("could not be found");
  });
});
