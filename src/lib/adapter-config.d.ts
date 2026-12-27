// Existing installations may store the interval or port as a string.
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            devicetype: 'Gateway' | 'Server';
            ip: string;
            username: string;
            password: string;
            interval: number | string;
            connection_type_ssl: boolean;
            connection_port: number | string;
            sync_roomsandscenes: boolean;
        }
    }
}

export {};
